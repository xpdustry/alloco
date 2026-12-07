/**
 * Implements offline `alloco recover` operations on `/data`.
 * Every mutation holds `store.lock` so it refuses to run alongside a live node.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Credentials from "#access/Credentials.ts";
import { appendNodeHistory } from "#access/Users.ts";
import { Host } from "#host/Host.ts";
import * as Commit from "#store/Commit.ts";
import * as CommitHooks from "#store/CommitHooks.ts";
import * as Failpoints from "#store/Failpoints.ts";
import * as KeyRing from "#store/KeyRing.ts";
import * as Preflight from "#store/Preflight.ts";
import * as ReadDb from "#store/ReadDb.ts";
import { WriteDb } from "#store/WriteDb.ts";
import * as WriteDbLayer from "#store/WriteDb.ts";

import * as BackupManifests from "./BackupManifests.ts";
import { copyDurably } from "./UpdateParts.ts";

class RecoveryRefused extends Schema.TaggedError<RecoveryRefused>()("RecoveryRefused", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

const refuse = (detail: string) => RecoveryRefused.make({ detail });

const { ASIDE, DATABASE, KEY_FILE, SIDECARS, STAGED } = Preflight;

const exclusively = Effect.fn("Recovery.exclusively")(function* (dataDir: string) {
  const host = yield* Host;
  const path = yield* Path.Path;
  const lock = path.join(dataDir, "store.lock");
  yield* host.acquireStoreLock(lock).pipe(
    Effect.catchTags({
      LockHeld: () => refuse(`alloco is using ${lock}. Stop it before recovering ${dataDir}.`),
    }),
  );
});

/** Builds an offline store layer with no event publishers attached. */
const offlineStore = (dataDir: string) =>
  Credentials.layer().pipe(
    Layer.provideMerge(KeyRing.layer({ path: `${dataDir}/${KEY_FILE}`, readOnly: true })),
    Layer.provideMerge(Commit.layer),
    Layer.provideMerge(ReadDb.layer),
    Layer.provideMerge(WriteDbLayer.layer({ filename: `${dataDir}/${DATABASE}` })),
    Layer.provide(Failpoints.layer),
    Layer.provide(CommitHooks.layer),
  );

const decodePeople = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ id: Schema.String, disabled_at: Schema.NullOr(Schema.Int) })),
);

interface PasswordReset {
  readonly personId: string;
  readonly reenabled: boolean;
  readonly sessionsRevoked: number;
}

export const resetPassword = Effect.fn("Recovery.resetPassword")(function* (options: {
  readonly dataDir: string;
  readonly username: string;
  readonly password: Redacted.Redacted<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(`${options.dataDir}/${DATABASE}`))) {
    return yield* refuse(`No ${DATABASE} in ${options.dataDir}`);
  }
  return yield* Effect.scoped(
    Effect.gen(function* () {
      yield* exclusively(options.dataDir);
      const context = yield* Layer.build(offlineStore(options.dataDir));
      const credentials = Context.get(context, Credentials.Credentials);
      const writeDb = Context.get(context, WriteDb);
      const passwordHash = yield* credentials.hashPassword(options.password);
      const now = yield* Clock.currentTimeMillis;
      return yield* writeDb.sql.withTransaction(
        Effect.gen(function* () {
          const sql = writeDb.sql;
          const [person] = yield* sql`
            SELECT id, disabled_at FROM persons
            WHERE username = ${options.username} AND deactivated_at IS NULL
          `.pipe(Effect.flatMap(decodePeople));
          if (person === undefined) {
            return yield* refuse(`no account is named ${options.username}`);
          }
          yield* sql`
            UPDATE persons
            SET password_hash = ${passwordHash}, disabled_at = NULL,
              revision = revision + 1, updated_at = ${now}
            WHERE id = ${person.id}
          `;
          const revoked = yield* sql`
            UPDATE sessions SET revoked_at = ${now}, user_agent = NULL, ip = NULL
            WHERE person_id = ${person.id} AND revoked_at IS NULL
            RETURNING id
          `;
          yield* sql`DELETE FROM session_allowances WHERE person_id = ${person.id}`;
          yield* appendNodeHistory({
            actor: { kind: "system", reason: "recover" },
            verb: "person.passwordReset",
            detail: { personId: person.id, offline: true },
            at: now,
          });
          const reset: PasswordReset = {
            personId: person.id,
            reenabled: person.disabled_at !== null,
            sessionsRevoked: revoked.length,
          };
          return reset;
        }).pipe(Effect.provideService(SqlClient.SqlClient, writeDb.sql)),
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
        ...problems.map((problem) => `- ${problem.what.replace(/^the database/u, "the backup")}`),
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
}

export const restoreDatabase = Effect.fn("Recovery.restoreDatabase")(function* (options: {
  readonly dataDir: string;
  readonly backupsDir: string;
  readonly backup: string;
}) {
  const path = yield* Path.Path;
  const host = yield* Host;
  const { dataDir } = options;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      yield* exclusively(dataDir);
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
      const sha256 = yield* copyDurably(file, dataDir, STAGED);
      const inspection = yield* vet(
        staged,
        path.join(dataDir, KEY_FILE),
        Option.map(manifest, (found) => found.sha256),
        sha256,
      );
      const fs = yield* FileSystem.FileSystem;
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
      };
      return restored;
    }),
  );
});
