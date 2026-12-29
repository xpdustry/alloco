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

import * as Credentials from "#access/Credentials.ts";
import * as Memberships from "#access/Memberships.ts";
import { appendNodeHistory } from "#access/People.ts";
import * as VolumeQuota from "#storage/VolumeQuota.ts";
import * as Commit from "#store/Commit.ts";
import * as KeyRing from "#store/KeyRing.ts";
import * as OfflineStore from "#store/OfflineStore.ts";
import * as Preflight from "#store/Preflight.ts";
import * as ReadDb from "#store/ReadDb.ts";
import * as StoreSchema from "#store/Schema.ts";
import { WriteDb } from "#store/WriteDb.ts";
import * as WriteDbLayer from "#store/WriteDb.ts";
import { WriteSql, provideSql } from "#store/WriteSql.ts";

import * as BackupManifests from "./BackupManifests.ts";
import { OfflineFailed } from "./SystemErrors.ts";
import { copyDurably, dropSidecars, holdUpdaterLock, refuseUnfinished } from "./UpdateParts.ts";

const refuse = (detail: string) => OfflineFailed.make({ detail });

const { ASIDE, DATABASE, KEY_FILE, SIDECARS, STAGED } = Preflight;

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
const exclusively = (dataDir: string) =>
  Effect.andThen(holdUpdaterLock(dataDir), holdStore(dataDir));

/** Proof that no node and no update runs on a data directory, for as long as it is provided. */
export class NodeStopped extends Context.Service<NodeStopped, { readonly dataDir: string }>()(
  "alloco/system/NodeStopped",
) {}

export const nodeStopped = (dataDir: string) =>
  Layer.effect(NodeStopped, Effect.as(exclusively(dataDir), NodeStopped.of({ dataDir })));

/** Finishing an update may put the database from before it back over what a recovery changes. */
const refuseUpdate = (dataDir: string) =>
  refuseUnfinished(
    dataDir,
    ` If it cannot finish, give the update up by hand: move update.running.json and update.json out of ${dataDir} and run this again. Then, if the node container is not of the release this command runs from, or there is none (\`alloco node list\` shows it), remove it with \`alloco node remove <name>\` and run \`alloco install\` with the options of this node.`,
  );

/** Builds an offline store layer with no event publishers attached. */
const offlineStore = (dataDir: string, passwordHash?: Credentials.PasswordHash) =>
  Credentials.layer({ passwordHash }).pipe(
    Layer.provideMerge(KeyRing.layer({ path: `${dataDir}/${KEY_FILE}`, readOnly: true })),
    Layer.provideMerge(Commit.layer),
    Layer.provideMerge(ReadDb.layer),
    Layer.provideMerge(WriteDbLayer.layer({ filename: `${dataDir}/${DATABASE}` })),
    Layer.provide(EventBus.layer()),
  );

const decodePeople = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Ids.PersonId,
      disabled_at: Schema.NullOr(Schema.Int),
      node_role_id: Schema.NullOr(Schema.String),
    }),
  ),
);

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
      yield* refuseUpdate(options.dataDir);
      const context = yield* Layer.build(offlineStore(options.dataDir, options.passwordHash));
      const credentials = Context.get(context, Credentials.Credentials);
      const writeDb = Context.get(context, WriteDb);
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
          return {
            personId: person.id,
            reenabled: person.disabled_at !== null,
            madeNodeAdmin: person.node_role_id !== Access.NODE_ADMIN_ROLE_ID,
            sessionsRevoked: revoked.length,
          };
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
  const manifestFile = BackupManifests.manifestKey(file.replace(/\.db$/u, ""));
  if (!(yield* fs.exists(file))) return yield* refuse(`no backup at ${file}`);
  const manifest = (yield* fs.exists(manifestFile))
    ? yield* fs.readFileString(manifestFile).pipe(
        Effect.flatMap(BackupManifests.decode),
        Effect.mapError(() => refuse(`${manifestFile} is unreadable`)),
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

/**
 * Puts the staged copy in place of `alloco.db`. The live log and index move aside first, so that
 * SQLite never replays them onto the restored file. `Preflight.settleSwap` finishes or undoes it.
 */
const swapIn = Effect.fn("Recovery.swapIn")(function* (dataDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const suffix of SIDECARS) {
    const live = path.join(dataDir, `${DATABASE}${suffix}`);
    if (yield* fs.exists(live)) yield* fs.rename(live, `${live}${ASIDE}`);
  }
  yield* fs.rename(path.join(dataDir, STAGED), path.join(dataDir, DATABASE));
  yield* Effect.scoped(Effect.flatMap(fs.open(dataDir, { flag: "r" }), (handle) => handle.sync));
  yield* Preflight.settleSwap(dataDir);
});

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
  const revoked = {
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
  volumesDir: string,
  revoke: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(volumesDir))) {
    return yield* refuse(
      `${volumesDir} is not here: mount the volumes directory (read-only will do) or pass --volumes-dir, so new volumes never share a project ID with one on disk`,
    );
  }
  const onDisk = yield* VolumeQuota.quotaProjectsIn(volumesDir);
  const first = onDisk.length === 0 ? null : Math.max(...onDisk) + 1;
  const now = yield* Clock.currentTimeMillis;
  if (schemaVersion < StoreSchema.LATEST_MIGRATION) yield* OfflineStore.migrate(staged);
  return yield* OfflineStore.transact(
    staged,
    Effect.gen(function* () {
      if (first !== null) yield* VolumeQuota.reserveQuotaProjectsBelow(first);
      return {
        firstQuotaProject: first,
        revoked: revoke ? yield* revokeCredentials(now) : null,
      };
    }),
  );
});

export const restoreDatabase = Effect.fn("Recovery.restoreDatabase")(function* (options: {
  readonly dataDir: string;
  readonly backupsDir: string;
  readonly volumesDir: string;
  readonly backup: string;
  readonly revokeCredentials?: boolean | undefined;
}) {
  const path = yield* Path.Path;
  const { dataDir } = options;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      yield* exclusively(dataDir);
      yield* refuseUpdate(dataDir);
      yield* Preflight.settleSwap(dataDir);
      const { file, manifest } = yield* locate(options.backupsDir, options.backup);
      const staged = path.join(dataDir, STAGED);
      yield* Effect.addFinalizer(() => Effect.ignore(Preflight.settleSwap(dataDir)));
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
        options.volumesDir,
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
      return {
        backup: file,
        sha256,
        installationId: inspection.installationId ?? "",
        previous,
        remaining: after.problems,
        replaced: was !== null && was !== inspection.installationId ? was : null,
        ...readied,
      };
    }),
  );
});
