import type { Catalog } from "@alloco/contract";
import * as SqliteMigrator from "@effect/sql-sqlite-bun/SqliteMigrator";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import { SqlClient } from "effect/sql";

import * as Preflight from "./Preflight.ts";
import * as Rows from "./Rows.ts";
import * as StoreSchema from "./Schema.ts";
import * as Sqlite from "./Sqlite.ts";
import { refineSqlError, StoreError } from "./StoreErrors.ts";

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
        { command: `${alloco} recover restore-db` },
        { text: "The second lists the backups. Restore the newest valid one." },
      ],
  ranAt: DateTime.makeUnsafe(integrity.checkedAt),
});

/** What each connection sets again: only `auto_vacuum` stays in the file. */
export const setPragmas = (sql: SqlClient.SqlClient) =>
  Effect.forEach(
    [
      "PRAGMA foreign_keys = ON",
      "PRAGMA synchronous = FULL",
      "PRAGMA auto_vacuum = INCREMENTAL",
      `PRAGMA journal_size_limit = ${StoreSchema.WAL_SIZE_LIMIT_BYTES}`,
    ],
    (pragma) => sql.unsafe(pragma),
    { concurrency: 1, discard: true },
  );

const unusable = (operation: string) => (cause: unknown) => StoreError.make({ operation, cause });

/** Runs the migrations up to `through` that the database has not run yet. */
export const migrate = (sql: SqlClient.SqlClient, through = StoreSchema.LATEST_MIGRATION) =>
  SqliteMigrator.run({ loader: StoreSchema.migrationsThrough(through) }).pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.catchTags({ MigrationError: unusable("migrate") }),
  );

const INCREMENTAL = 2;

/** The client sets WAL before our pragmas, which fixes `auto_vacuum`: only a `VACUUM` changes it. */
const incrementalVacuum = Effect.fn("WriteDb.incrementalVacuum")(function* (
  sql: SqlClient.SqlClient,
) {
  const mode = yield* sql`SELECT auto_vacuum AS count FROM pragma_auto_vacuum()`.pipe(Rows.count);
  if (mode === INCREMENTAL) return;
  const tables = yield* sql`SELECT count(*) AS count FROM sqlite_schema`.pipe(Rows.count);
  if (tables === 0) yield* sql.unsafe("VACUUM");
});

/** Leaves a sound, private database file in `directory`, or refuses the one that is there. */
const prepare = Effect.fn("WriteDb.prepare")(function* (directory: string, filename: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(directory))) {
    yield* fs.makeDirectory(directory, { recursive: true, mode: Preflight.PRIVATE_DIRECTORY });
    yield* fs.chmod(directory, Preflight.PRIVATE_DIRECTORY);
  }
  const settled = yield* Preflight.settleSwap(directory);
  if (settled.length > 0) {
    yield* Effect.logWarning(
      settled.includes(Preflight.STAGED)
        ? "a restore-db stopped before it swapped the backup in: the database that was live is back in place; run restore-db again to restore"
        : "a restore-db stopped after it swapped the backup in: the restored database is in place",
    ).pipe(Effect.annotateLogs({ dataDir: directory, found: settled.join(", ") }));
  }
  const { database } = yield* Preflight.ensure(directory);
  if (database === "missing") {
    yield* fs.writeFile(filename, new Uint8Array(), { flag: "wx", mode: Preflight.PRIVATE_FILE });
    yield* fs.chmod(filename, Preflight.PRIVATE_FILE);
  }
  return database === "present" ? "SQLite's quick check passed at boot" : "a new database";
});

const make = Effect.fn("WriteDb.make")(function* ({ filename }: { readonly filename: string }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (path.basename(filename) !== Sqlite.DATABASE) {
    return yield* Effect.die(`the store's database is named ${Sqlite.DATABASE}, not ${filename}`);
  }
  const detail = yield* prepare(path.dirname(filename), filename).pipe(
    Effect.catchTags({ PlatformError: unusable("open") }),
  );
  const checkedAt = yield* Clock.currentTimeMillis;
  const integrity = yield* Ref.make<Integrity>({ sound: true, detail, depth: "quick", checkedAt });
  const sql = yield* Sqlite.open(filename, { readonly: false }).pipe(
    refineSqlError("open"),
    Sqlite.retryBusy,
  );
  yield* setPragmas(sql).pipe(
    Effect.andThen(incrementalVacuum(sql)),
    Effect.andThen(migrate(sql)),
    refineSqlError("migrate"),
    Sqlite.retryBusy,
  );

  /** Writes a copy of the database to `destination`, which appears only once whole. */
  const backup = Effect.fn("WriteDb.backup")(
    function* (destination: string) {
      const directory = yield* fs.makeTempDirectoryScoped({
        directory: path.dirname(destination),
        prefix: ".alloco-backup-",
      });
      yield* fs.chmod(directory, Preflight.PRIVATE_DIRECTORY);
      const staged = path.join(directory, "backup.db");
      const reading = yield* Sqlite.open(filename, { readonly: true });
      yield* reading`VACUUM INTO ${staged}`.pipe(refineSqlError("backup"), Sqlite.retryBusy);
      yield* fs.chmod(staged, Preflight.PRIVATE_FILE);
      yield* fs.rename(staged, destination);
    },
    Effect.scoped,
    refineSqlError("backup"),
    Effect.catchTags({ PlatformError: unusable("backup") }),
  );

  return {
    /** The one connection that writes. Its transactions belong to `CommitCoordinator`. */
    sql,
    filename,
    /** The last integrity check: the quick one at boot, then the full one of each backup. */
    integrity: Ref.get(integrity),
    recordIntegrity: (verdict: Integrity) => Ref.set(integrity, verdict),
    backup,
  };
});

export class WriteDb extends Context.Service<WriteDb>()("alloco/store/WriteDb", { make }) {}

export const layer = (options: { readonly filename: string }) =>
  Layer.effect(WriteDb, make(options));
