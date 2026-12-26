/**
 * Implements offline `alloco recover` operations on `/data`.
 * Every mutation holds `updater.lock` and `store.lock` so it refuses to run alongside an update
 * or a live node.
 */
import { Access, Ids } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Credentials from "#access/CredentialSecrets.ts";
import * as Memberships from "#access/MembershipService.ts";
import { appendNodeHistory } from "#access/PeopleService.ts";
import * as BuildDisks from "#builds/BuildDisks.ts";
import * as VolumeQuota from "#storage/VolumeQuota.ts";
import * as Commit from "#store/Commit.ts";
import * as Failpoints from "#store/Failpoints.ts";
import * as IdCounter from "#store/IdCounter.ts";
import * as KeyRing from "#store/KeyRing.ts";
import * as OfflineStore from "#store/OfflineStore.ts";
import * as Preflight from "#store/Preflight.ts";
import * as ReadDb from "#store/ReadDb.ts";
import { type Query, ReadSql, reader } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import * as StoreSchema from "#store/Schema.ts";
import { WriteDb } from "#store/WriteDb.ts";
import * as WriteDbLayer from "#store/WriteDb.ts";
import { WriteSql, provideSql } from "#store/WriteSql.ts";

import * as BackupManifests from "./BackupManifests.ts";
import * as IdGuard from "./IdGuard.ts";
import { copyDurably, dropSidecars, holdUpdaterLock } from "./UpdateParts.ts";
import * as UpdateRecord from "./UpdateRecord.ts";
import * as UpdaterStorage from "./UpdaterStorage.ts";

class RecoveryRefused extends Schema.TaggedError<RecoveryRefused>()("RecoveryRefused", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

export const refuse = (detail: string) => RecoveryRefused.make({ detail });

const { ASIDE, DATABASE, KEY_FILE, SIDECARS, STAGED } = Preflight;

/** Holds `updater.lock`: no update, install or recovery runs alongside. */
const holdUpdater = (dataDir: string) =>
  holdUpdaterLock(dataDir).pipe(
    Effect.catchTags({
      LockHeld: () =>
        refuse(`An update or install is using ${dataDir}/updater.lock. Wait for it to finish.`),
    }),
  );

/** Holds `store.lock`: no node runs on `dataDir`. */
const holdStore = Effect.fn("Recovery.holdStore")(function* (dataDir: string) {
  const host = yield* Host;
  const path = yield* Path.Path;
  const lock = path.join(dataDir, "store.lock");
  yield* host.acquireStoreLock(lock).pipe(
    Effect.catchTags({
      LockHeld: () => refuse(`alloco is using ${lock}. Stop it first.`),
    }),
  );
});

/** Holds `updater.lock`, then `store.lock`, in the updater's order: no update or node runs alongside. */
export const exclusively = (dataDir: string) =>
  Effect.andThen(holdUpdater(dataDir), holdStore(dataDir));

/**
 * Refuses while `update.json` records an update not yet settled: its rollback would put the
 * pre-update database back over the change. Called with `updater.lock` held, so no updater runs.
 */
const refuseUnsettledUpdate = Effect.fn("Recovery.refuseUnsettledUpdate")(function* (
  dataDir: string,
) {
  const file = `${dataDir}/update.json`;
  const found = yield* UpdateRecord.read(dataDir).pipe(
    Effect.catchTags({
      UpdateRecordUnreadable: (error) => refuse(error.message),
    }),
  );
  if (Option.isSome(found) && !(yield* UpdateRecord.isSettled(dataDir, found.value))) {
    // Only the release that knows the format can finish it, and it can: it is not to be given up.
    const storage = yield* UpdaterStorage.make(dataDir);
    const unread = yield* Effect.flip(storage.read()).pipe(Effect.option);
    if (Option.isSome(unread) && unread.value._tag === "UpdateRecordRefused") {
      if (unread.value.why === "format") return yield* refuse(unread.value.message);
    }
    // Boot and the updater both read a missing update.json as no update: nothing rolls back then.
    return yield* refuse(
      `Update ${found.value.updateId} is ${found.value.stage} in ${file}, and finishing it may put the pre-update database back over this. Run \`alloco update resume\` to finish it first. If it cannot finish, give the update up by hand: move ${file} aside and run this again. Then, if the node container is not of the release this command runs from, or there is none (\`alloco node list\` shows it), remove it with \`alloco node remove <name>\` and run \`alloco install\` with the options of this node.`,
    );
  }
});

/** Builds an offline store layer with no event publishers attached. */
const offlineStore = (dataDir: string, passwordHash?: Credentials.PasswordHash) =>
  Credentials.layer({ passwordHash }).pipe(
    Layer.provideMerge(KeyRing.layer({ path: `${dataDir}/${KEY_FILE}`, readOnly: true })),
    Layer.provideMerge(Commit.layer),
    Layer.provideMerge(ReadDb.layer),
    Layer.provideMerge(WriteDbLayer.layer({ filename: `${dataDir}/${DATABASE}` })),
    Layer.provide(Failpoints.layer),
    Layer.provide(EventBus.layer()),
  );

const InstallationRow = Schema.Struct({ id: Schema.String });

const installationOf = ReadSql.use(
  (sql) => sql`SELECT id FROM installation WHERE singleton = 1`,
).pipe(
  Rows.one(InstallationRow),
  Effect.map((row) => row.id),
);

/**
 * Mints with the node's counter while the node is stopped: `ids.next` and the live database's IDs,
 * nothing else looked at, so the gap unless `ids.next` already holds it unchecked. The next boot
 * looks at the engine and the folders.
 */
const countOffline = Effect.fn("Recovery.countOffline")(function* (dataDir: string, sql: Query) {
  const inDb = <A, E>(statement: Effect.Effect<A, E, ReadSql>) =>
    Effect.provideService(statement, ReadSql, reader(sql));
  const installation = yield* inDb(installationOf);
  const salt = IdCounter.saltOf(installation);
  const decision = yield* IdCounter.settle({
    dataDir,
    inDatabase: inDb(IdCounter.highestInDatabase(salt)),
    sightings: IdCounter.NOT_LOOKED,
  });
  const counter = yield* IdCounter.reserving(dataDir, decision, salt);
  yield* IdCounter.mintWith(counter);
});

const decodePeople = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Ids.PersonId,
      disabled_at: Schema.NullOr(Schema.Int),
      node_role_id: Schema.NullOr(Schema.String),
    }),
  ),
);

interface PasswordReset {
  readonly personId: string;
  readonly reenabled: boolean;
  /** Whether the reset made them Node Admin: `false` when they already were. */
  readonly madeNodeAdmin: boolean;
  readonly sessionsRevoked: number;
}

/**
 * Sets a person's password, enables them again, makes them Node Admin on the node, and signs them
 * out everywhere: what a node's operator runs to get back in.
 */
export const resetPassword = Effect.fn("Recovery.resetPassword")(function* (options: {
  readonly dataDir: string;
  readonly username: string;
  readonly password: Redacted.Redacted<string>;
  /** Argon2id's cost; the node's own unless a test asks for less. */
  readonly passwordHash?: Credentials.PasswordHash;
}) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(`${options.dataDir}/${DATABASE}`))) {
    return yield* refuse(`No ${DATABASE} in ${options.dataDir}`);
  }
  return yield* Effect.scoped(
    Effect.gen(function* () {
      yield* exclusively(options.dataDir);
      yield* refuseUnsettledUpdate(options.dataDir);
      const context = yield* Layer.build(offlineStore(options.dataDir, options.passwordHash));
      const credentials = Context.get(context, Credentials.Credentials);
      const writeDb = Context.get(context, WriteDb);
      yield* countOffline(options.dataDir, writeDb.sql);
      const passwordHash = yield* credentials.hashPassword(options.password);
      const now = yield* Clock.currentTimeMillis;
      return yield* writeDb.sql.withTransaction(
        Effect.gen(function* () {
          const sql = writeDb.sql;
          const [person] = yield* sql`
            SELECT p.id, p.disabled_at, m.role_id AS node_role_id FROM person p
            LEFT JOIN membership m ON m.person_id = p.id AND m.scope = ${Access.NODE_SCOPE}
            WHERE p.username = ${options.username} AND p.deactivated_at IS NULL
          `.pipe(Effect.flatMap(decodePeople));
          if (person === undefined) {
            return yield* refuse(`no account is named ${options.username}`);
          }
          yield* sql`
            UPDATE person
            SET password_hash = ${passwordHash}, disabled_at = NULL,
              revision = revision + 1, updated_at = ${now}
            WHERE id = ${person.id}
          `;
          yield* Memberships.put({
            person: person.id,
            role: Access.NODE_ADMIN_ROLE_ID,
            scope: Access.NODE_SCOPE,
            now,
          });
          const revoked = yield* sql`
            UPDATE session SET revoked_at = ${now}, user_agent = NULL, ip = NULL
            WHERE person_id = ${person.id} AND revoked_at IS NULL
            RETURNING id
          `;
          yield* appendNodeHistory({
            actor: { kind: "system", reason: "recover" },
            verb: "person.passwordReset",
            detail: { personId: person.id, offline: true },
            at: now,
          });
          const reset: PasswordReset = {
            personId: person.id,
            reenabled: person.disabled_at !== null,
            madeNodeAdmin: person.node_role_id !== Access.NODE_ADMIN_ROLE_ID,
            sessionsRevoked: revoked.length,
          };
          return reset;
        }).pipe(provideSql(writeDb.sql)),
      );
    }),
  );
});

const locate = Effect.fn("Recovery.locate")(function* (backupsDir: string, backup: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = BackupManifests.isBackupId(backup)
    ? path.join(backupsDir, `${backup}.db`)
    : path.resolve(backup);
  const manifestFile = `${file.endsWith(".db") ? file.slice(0, -3) : file}${BackupManifests.SUFFIX}`;
  if (!(yield* fs.exists(file))) return yield* refuse(`no backup at ${file}`);
  const manifest = (yield* fs.exists(manifestFile))
    ? yield* fs.readFileString(manifestFile).pipe(
        Effect.flatMap(BackupManifests.decode),
        Effect.mapError(() => RecoveryRefused.make({ detail: `${manifestFile} is unreadable` })),
        Effect.asSome,
      )
    : Option.none<BackupManifests.Manifest>();
  if (BackupManifests.isBackupId(backup) && Option.isNone(manifest)) {
    return yield* refuse(`backup ${backup} has no manifest in ${backupsDir}`);
  }
  return { file, manifest };
});

const OLD_BACKUP = `install alloco ${StoreSchema.UPGRADE_FLOOR.release}, restore this backup with it and start it once. Then update to this version`;

const vet = Effect.fn("Recovery.vet")(function* (
  staged: string,
  keyFile: string,
  expected: Option.Option<string>,
  actual: string,
) {
  if (Option.isSome(expected) && expected.value !== actual) {
    return yield* refuse(
      `the backup has SHA-256 ${actual}, not the ${expected.value} its manifest records`,
    );
  }
  const { inspection, problems } = yield* Preflight.vet({ file: staged, depth: "full", keyFile });
  if (inspection === null || problems.length > 0) {
    return yield* refuse(
      [
        "the backup cannot be restored:",
        ...problems.map(
          ({ code, what, fix }) =>
            `- ${what.replace(/^the database/u, "the backup")}\n  fix: ${code === "schema-older" ? OLD_BACKUP : fix}`,
        ),
      ].join("\n"),
    );
  }
  return inspection;
});

/**
 * Preserves the replaced database and its WAL/SHM sidecars byte-for-byte as
 * `alloco.db.before-restore-<millis>` without opening SQLite, so a corrupt database never blocks
 * the restore.
 */
const keepCurrent = Effect.fn("Recovery.keepCurrent")(function* (dataDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const current = path.join(dataDir, DATABASE);
  if (!(yield* fs.exists(current))) return null;
  const kept = `${DATABASE}.before-restore-${yield* Clock.currentTimeMillis}`;
  for (const suffix of ["", ...SIDECARS]) {
    if (yield* fs.exists(`${current}${suffix}`)) {
      yield* copyDurably(`${current}${suffix}`, dataDir, `${kept}${suffix}`);
    }
  }
  return path.join(dataDir, kept);
});

/** Renames `from` over `to` and fsyncs `dir` so the swap survives power loss. */
const renameDurably = Effect.fn("Recovery.renameDurably")(function* (
  dir: string,
  from: string,
  to: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.rename(path.join(dir, from), path.join(dir, to));
  yield* Effect.scoped(Effect.flatMap(fs.open(dir, { flag: "r" }), (handle) => handle.sync));
});

/**
 * Swaps the staged copy into `alloco.db`.
 * Moves live WAL/SHM sidecars aside first so SQLite cannot replay them onto the restored file;
 * restores them if the rename fails, and deletes them only after the swap is fsynced.
 */
const swapIn = Effect.fn("Recovery.swapIn")(function* (dataDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const host = yield* Host;
  const path = yield* Path.Path;
  const moved: Array<string> = [];
  const restoreMoved = Effect.forEach(
    moved,
    (live) => renameDurably(dataDir, `${live}${ASIDE}`, live),
    { concurrency: 1 },
  );
  yield* Effect.forEach(
    SIDECARS,
    (suffix) =>
      Effect.gen(function* () {
        const live = `${DATABASE}${suffix}`;
        if (!(yield* fs.exists(path.join(dataDir, live)))) return;
        yield* fs.rename(path.join(dataDir, live), path.join(dataDir, `${live}${ASIDE}`));
        moved.push(live);
      }),
    { concurrency: 1 },
  ).pipe(Effect.tapError(() => restoreMoved));
  // Only a failed rename itself restores the live sidecars; once the staged copy is in place,
  // reattaching old sidecars beside the backup database would replay them onto it.
  yield* fs
    .rename(path.join(dataDir, STAGED), path.join(dataDir, DATABASE))
    .pipe(Effect.tapError(() => restoreMoved));
  yield* Effect.scoped(Effect.flatMap(fs.open(dataDir, { flag: "r" }), (handle) => handle.sync));
  yield* Effect.forEach(moved, (live) => host.removePath(dataDir, `${live}${ASIDE}`), {
    concurrency: 1,
  });
});

interface Revoked {
  readonly sessions: number;
  readonly tokens: number;
  readonly invites: number;
}

/** Revokes every session and API token, and withdraws every pending invite. */
const revokeCredentials = Effect.fn("Recovery.revokeCredentials")(function* (now: number) {
  const sql = yield* WriteSql;
  const sessions = yield* sql`
    UPDATE session SET revoked_at = ${now}, user_agent = NULL, ip = NULL
    WHERE revoked_at IS NULL RETURNING id
  `;
  const tokens =
    yield* sql`UPDATE token SET revoked_at = ${now} WHERE revoked_at IS NULL RETURNING id`;
  const invites = yield* sql`
    UPDATE invite SET withdrawn_at = ${now}
    WHERE used_at IS NULL AND withdrawn_at IS NULL RETURNING id
  `;
  const revoked: Revoked = {
    sessions: sessions.length,
    tokens: tokens.length,
    invites: invites.length,
  };
  yield* appendNodeHistory({
    actor: { kind: "system", reason: "recover" },
    verb: "system.restore.credentialsRevoked",
    detail: {
      offline: true,
      sessions: String(revoked.sessions),
      tokens: String(revoked.tokens),
      invites: String(revoked.invites),
    },
    at: now,
  });
  return revoked;
});

/**
 * Readies the vetted copy before it goes live: brought to this build's schema (a backup may predate
 * migrations the node would run at boot), no new volume takes the project ID of a directory made
 * after the backup, which the restored store does not know of, every build directory's project ID
 * is its owner's again, no new entity takes an ID still on disk or handed out after the backup, and,
 * when asked, no session, API token or invite it holds signs in again.
 */
const prepareStaged = Effect.fn("Recovery.prepareStaged")(function* (
  staged: string,
  schemaVersion: number,
  folders: { readonly dataDir: string; readonly volumesDir: string; readonly backupsDir: string },
  revoke: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const { dataDir, volumesDir } = folders;
  if (!(yield* fs.exists(volumesDir))) {
    return yield* refuse(
      `${volumesDir} is not here: mount the volumes directory (read-only will do) or pass --volumes-dir, so new volumes never share a project ID with one on disk`,
    );
  }
  const onDisk = yield* VolumeQuota.quotaProjectsIn(volumesDir);
  const first = onDisk.length === 0 ? null : Math.max(...onDisk) + 1;
  const buildDisks = yield* BuildDisks.quotaProjectsIn(volumesDir);
  const now = yield* Clock.currentTimeMillis;
  if (schemaVersion < StoreSchema.LATEST_MIGRATION) yield* OfflineStore.migrate(staged);
  // The backup's counter is behind what was handed out since: past `ids.next`, every ID of this
  // installation in the folders, and a gap for what left no trace here. The engine is the next boot's.
  const installation = yield* OfflineStore.transact(staged, installationOf);
  const salt = IdCounter.saltOf(installation);
  const inFolders = yield* IdGuard.inFolders(
    { ...folders, consoleDir: `${dataDir}/console` },
    salt,
  );
  const ids = yield* IdCounter.settle({
    dataDir,
    inDatabase: OfflineStore.transact(staged, IdCounter.highestInDatabase(salt)),
    // The engine is not looked at here: unchecked, so the next boot that cannot look adds nothing more.
    sightings: { seen: inFolders.seen, unchecked: true },
    restore: true,
  });
  const counter = yield* IdCounter.reserving(dataDir, ids, salt);
  yield* IdCounter.mintWith(counter);
  return yield* OfflineStore.transact(
    staged,
    Effect.gen(function* () {
      if (first !== null) yield* VolumeQuota.reserveQuotaProjectsBelow(first);
      yield* BuildDisks.adoptQuotaProjects(buildDisks, now);
      return {
        firstQuotaProject: first,
        idCounter: ids.start,
        idCounterChecked: !inFolders.unchecked,
        revoked: revoke ? yield* revokeCredentials(now) : null,
      };
    }),
  );
});

interface Restored {
  readonly backup: string;
  readonly sha256: string;
  readonly installationId: string;
  readonly previous: string | null;
  readonly remaining: ReadonlyArray<Preflight.Problem>;
  /**
   * Installation ID of the replaced database when it differs from the backup's.
   * Alloco never removes another installation's containers, so a replaced gateway could still hold
   * ports 80 and 443.
   */
  readonly replaced: string | null;
  /** The lowest project ID new volumes may take, past every one in the volumes directory. */
  readonly firstQuotaProject: number | null;
  /** Where the ID counter starts: past every ID handed out or seen here, plus a gap. */
  readonly idCounter: number;
  /** Every folder was read; when not, an ID named only in one may be handed out again. */
  readonly idCounterChecked: boolean;
  /** What `--revoke-credentials` revoked; `null` when not asked, so what the backup knew holds. */
  readonly revoked: Revoked | null;
}

/** What `restore-db` says of the ID counter: no more than it looked at. */
export const idCounterLine = (restored: {
  readonly idCounter: number;
  readonly idCounterChecked: boolean;
}) =>
  restored.idCounterChecked
    ? `${restored.idCounter}, past every ID handed out or found here`
    : `${restored.idCounter}, past every ID handed out or found in the folders it could read; some could not be (see the warning above)`;

export const restoreDatabase = Effect.fn("Recovery.restoreDatabase")(function* (options: {
  readonly dataDir: string;
  readonly backupsDir: string;
  readonly volumesDir: string;
  readonly backup: string;
  readonly revokeCredentials?: boolean | undefined;
}) {
  const path = yield* Path.Path;
  const host = yield* Host;
  const { dataDir } = options;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      yield* exclusively(dataDir);
      yield* refuseUnsettledUpdate(dataDir);
      yield* Preflight.settleSwap(dataDir);
      const { file, manifest } = yield* locate(options.backupsDir, options.backup);
      const staged = path.join(dataDir, STAGED);
      yield* Effect.addFinalizer(() =>
        Effect.ignore(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            // Keep the staged marker if any live sidecar is still aside so settleSwap puts it back.
            for (const suffix of SIDECARS) {
              if (yield* fs.exists(path.join(dataDir, `${DATABASE}${suffix}${ASIDE}`))) return;
            }
            yield* Effect.forEach(
              ["", ...SIDECARS],
              (suffix) => host.removePath(dataDir, `${STAGED}${suffix}`),
              { concurrency: 1 },
            );
          }),
        ),
      );
      const fs = yield* FileSystem.FileSystem;
      yield* dropSidecars(dataDir, STAGED);
      const sha256 = yield* copyDurably(file, dataDir, STAGED);
      if (Option.isNone(manifest) && (yield* fs.exists(`${file}-wal`))) {
        yield* copyDurably(`${file}-wal`, dataDir, `${STAGED}-wal`);
      }
      const inspection = yield* vet(
        staged,
        path.join(dataDir, KEY_FILE),
        Option.map(manifest, (found) => found.sha256),
        sha256,
      );
      const readied = yield* prepareStaged(
        staged,
        inspection.schemaVersion,
        { dataDir, volumesDir: options.volumesDir, backupsDir: options.backupsDir },
        options.revokeCredentials === true,
      );
      const before = yield* Preflight.check({
        dataDir,
        depth: "quick",
        snapshotDir: yield* fs.makeTempDirectoryScoped({ prefix: "alloco-replaced-" }),
      });
      const was = before.inspection?.installationId ?? null;
      // Before this point the live database and sidecars remain untouched; renames cannot fail with ENOSPC.
      const previous = yield* keepCurrent(dataDir);
      yield* swapIn(dataDir);
      // Inspect a copy so SQLite does not create WAL/SHM sidecars beside the restored file.
      const after = yield* Preflight.check({
        dataDir,
        depth: "quick",
        snapshotDir: yield* fs.makeTempDirectoryScoped({ prefix: "alloco-restored-" }),
      });
      const restored: Restored = {
        backup: file,
        sha256,
        installationId: inspection.installationId ?? "",
        previous,
        remaining: after.problems,
        replaced: was !== null && was !== inspection.installationId ? was : null,
        ...readied,
      };
      return restored;
    }),
  );
});
