import { type Catalog, FileMode } from "@alloco/contract";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as SqliteMigrator from "@effect/sql-sqlite-bun/SqliteMigrator";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { Reactivity } from "effect/reactivity";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Preflight from "./Preflight.ts";
import * as Rows from "./Rows.ts";
import * as StoreSchema from "./Schema.ts";
import {
  fromSqlError,
  StoreBusy,
  StoreError,
  type StoreFailure,
  toStoreFailure,
} from "./StoreErrors.ts";

const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });
const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });

/** `bun:sqlite` blocks the event loop during `busy_timeout`, so keep it short and use async Effect retries. */
export const BUSY_TIMEOUT_MILLIS = 250;

const BUSY_RETRIES = 6;
const busyBackoff = Schedule.exponential("20 millis");

export interface Integrity {
  readonly sound: boolean;
  readonly detail: string;
  readonly depth: Preflight.Depth;
  readonly checkedAt: number;
}

export const healthCheckOf = (
  integrity: Integrity,
  alloco = "alloco",
): Catalog.NodeHealthCheck => ({
  id: "store-integrity",
  status: integrity.sound ? "pass" : "degraded",
  title: integrity.sound ? "Database integrity" : "The database is damaged",
  found: integrity.detail,
  effect: integrity.sound
    ? "The database passed its integrity check."
    : "Reads may fail or return incorrect data. New system backups are blocked. Existing backups are preserved.",
  fix: integrity.sound
    ? null
    : [
        {
          text: "Run these on the host. Copy both first: the panel is gone while Alloco is stopped.",
        },
        { command: `${alloco} node stop` },
        { command: `${alloco} recover doctor` },
        { text: "The second prints the command that restores the newest valid backup." },
      ],
  ranAt: DateTime.makeUnsafe(integrity.checkedAt),
});

interface Shape {
  /** Single SQLite write connection; transactions belong exclusively to `CommitCoordinator`. */
  readonly sql: SqliteClient.SqliteClient & SqlClient.SqlClient;
  readonly filename: string;
  /** Retries `effect` with exponential backoff while it fails with `StoreBusy`. */
  readonly retryBusy: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** Latest integrity check result (boot quick check, updated by each backup's full check). */
  readonly integrity: Effect.Effect<Integrity>;
  readonly recordIntegrity: (verdict: Integrity) => Effect.Effect<void>;
  readonly backup: (destinationPath: string) => Effect.Effect<void, StoreFailure>;
}

export class WriteDb extends Context.Service<WriteDb, Shape>()("alloco/store/WriteDb") {}

const isBusy = Schema.is(StoreBusy);

const retryBusy = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Bounded.retry(effect, { while: isBusy, schedule: busyBackoff, times: BUSY_RETRIES });

// `SqliteClient` enables WAL before our pragmas run, locking in the DB header's `auto_vacuum` mode; run `VACUUM` once on an empty DB to switch to `INCREMENTAL`.
const incrementalVacuum = Effect.fn("WriteDb.incrementalVacuum")(function* (
  sql: SqlClient.SqlClient,
) {
  const mode = yield* sql`SELECT auto_vacuum AS count FROM pragma_auto_vacuum()`.pipe(Rows.count);
  if (mode === INCREMENTAL) return;
  const tables = yield* sql`SELECT count(*) AS count FROM sqlite_schema`.pipe(Rows.count);
  if (tables === 0) yield* sql.unsafe("VACUUM");
});

const INCREMENTAL = 2;

const make = Effect.fn("WriteDb.make")(function* (options: { readonly filename: string }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const unusable = (operation: string) => (cause: unknown) => StoreError.make({ operation, cause });
  const directory = path.dirname(options.filename);

  if (path.basename(options.filename) !== Preflight.DATABASE) {
    return yield* Effect.die(
      `the store's database is named ${Preflight.DATABASE}, not ${options.filename}`,
    );
  }

  const integrity = yield* Effect.gen(function* () {
    if (!(yield* fs.exists(directory))) {
      yield* fs.makeDirectory(directory, { recursive: true, mode: PRIVATE_DIRECTORY });
      yield* fs.chmod(directory, PRIVATE_DIRECTORY);
    }
    const settled = yield* Preflight.settleSwap(directory);
    if (settled.length > 0) {
      yield* Effect.logWarning(
        settled.includes(Preflight.STAGED)
          ? "a restore-db stopped before it swapped the backup in: the database that was live is back in place; run restore-db again to restore"
          : "a restore-db stopped after it swapped the backup in: the restored database is in place",
      ).pipe(Effect.annotateLogs({ dataDir: directory, found: settled.join(", ") }));
    }
    const report = yield* Preflight.ensure({ dataDir: directory, depth: "quick" });
    if (report.database === "missing") {
      yield* fs.writeFile(options.filename, new Uint8Array(), { flag: "wx", mode: PRIVATE_FILE });
      yield* fs.chmod(options.filename, PRIVATE_FILE);
    }
    const verdict: Integrity = {
      sound: true,
      detail:
        report.database === "present" ? "SQLite's quick check passed at boot" : "a new database",
      depth: "quick",
      checkedAt: yield* Clock.currentTimeMillis,
    };
    return yield* Ref.make(verdict);
  }).pipe(Effect.catchTags({ PlatformError: unusable("open") }));

  const sql = yield* SqliteClient.make({
    filename: options.filename,
    busyTimeout: BUSY_TIMEOUT_MILLIS,
    spanAttributes: Preflight.SPAN_ATTRIBUTES,
  }).pipe(
    Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
    Effect.mapError(fromSqlError("open")),
    retryBusy,
  );

  yield* Effect.forEach(StoreSchema.connectionPragmas, (pragma) => sql.unsafe(pragma), {
    concurrency: 1,
    discard: true,
  }).pipe(Effect.mapError(fromSqlError("open")));

  yield* incrementalVacuum(sql).pipe(Effect.mapError(fromSqlError("open")), retryBusy);

  yield* SqliteMigrator.run({ loader: StoreSchema.migrations }).pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.catchTags({
      SqlError: (error) => Effect.fail(toStoreFailure("migrate", error)),
      MigrationError: (error) =>
        Effect.fail(StoreError.make({ operation: "migrate", cause: error })),
    }),
    retryBusy,
  );

  return WriteDb.of({
    sql,
    filename: options.filename,
    retryBusy,
    integrity: Ref.get(integrity),
    recordIntegrity: (verdict) => Ref.set(integrity, verdict),
    backup: Effect.fn("WriteDb.backup")(function* (destinationPath: string) {
      const resolvedDest = path.resolve(destinationPath);
      const resolvedSrc = path.resolve(options.filename);
      if (resolvedDest === resolvedSrc) {
        return yield* StoreError.make({
          operation: "backup",
          cause: "backup destination must not alias the live database",
        });
      }
      const symlink = yield* Effect.option(fs.readLink(destinationPath));
      if (Option.isSome(symlink)) {
        return yield* StoreError.make({
          operation: "backup",
          cause: "backup destination must not be a symlink",
        });
      }
      const existingDest = yield* Effect.option(fs.stat(destinationPath));
      if (Option.isSome(existingDest)) {
        const srcStat = yield* fs.stat(options.filename).pipe(Effect.mapError(unusable("backup")));
        if (
          Option.isSome(existingDest.value.ino) &&
          Option.isSome(srcStat.ino) &&
          existingDest.value.dev === srcStat.dev &&
          existingDest.value.ino.value === srcStat.ino.value
        ) {
          return yield* StoreError.make({
            operation: "backup",
            cause: "backup destination must not alias the live database",
          });
        }
      }
      yield* Effect.scoped(
        Effect.gen(function* () {
          const stagingDir = yield* Effect.acquireRelease(
            fs
              .makeTempDirectory({
                directory: path.dirname(destinationPath),
                prefix: ".alloco-backup-",
              })
              .pipe(
                Effect.tap((dir) => fs.chmod(dir, PRIVATE_DIRECTORY)),
                Effect.mapError(unusable("backup")),
              ),
            (dir) => Effect.ignore(fs.remove(dir, { recursive: true, force: true })),
          );
          const stagedFile = path.join(stagingDir, "backup.db");
          const reader = yield* SqliteClient.make({
            filename: options.filename,
            readonly: true,
            busyTimeout: BUSY_TIMEOUT_MILLIS,
            spanAttributes: Preflight.SPAN_ATTRIBUTES,
          }).pipe(
            Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
            Effect.mapError(fromSqlError("backup")),
          );
          yield* reader`VACUUM INTO ${stagedFile}`.pipe(
            Effect.mapError(fromSqlError("backup")),
            retryBusy,
          );
          yield* fs.chmod(stagedFile, PRIVATE_FILE).pipe(Effect.mapError(unusable("backup")));
          yield* fs.rename(stagedFile, destinationPath).pipe(Effect.mapError(unusable("backup")));
        }),
      );
    }),
  });
});

export const layer = (options: { readonly filename: string }) =>
  Layer.effect(WriteDb, make(options));
