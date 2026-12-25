/** Offline `alloco.db` utilities for the updater and `alloco recover`. Only `migrate` runs migrations. */
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as SqliteMigrator from "@effect/sql-sqlite-bun/SqliteMigrator";
import * as Effect from "effect/Effect";
import { Reactivity } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { SqlClient, type SqlError } from "effect/sql";

import { ReadSql, reader } from "./ReadSql.ts";
import * as StoreSchema from "./Schema.ts";
import { fromSqlError, StoreError } from "./StoreErrors.ts";
import { BUSY_TIMEOUT_MILLIS } from "./WriteDb.ts";
import { type Tx, provideSql } from "./WriteSql.ts";

const open = (filename: string, readonly: boolean) =>
  SqliteClient.make({ filename, readonly, busyTimeout: BUSY_TIMEOUT_MILLIS }).pipe(
    Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
    Effect.mapError(fromSqlError("offline.open")),
  );

const decodeCheckpoint = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ busy: Schema.Int })]),
);

/** Runs `PRAGMA wal_checkpoint(TRUNCATE)` so the main DB file is standalone. Fails if any writer holds the DB. */
export const checkpoint = Effect.fn("Offline.checkpoint")(function* (filename: string) {
  yield* Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* open(filename, false);
      const [{ busy }] = yield* sql
        .unsafe("PRAGMA wal_checkpoint(TRUNCATE)")
        .pipe(
          Effect.mapError(fromSqlError("offline.checkpoint")),
          Effect.flatMap(decodeCheckpoint),
        );
      if (busy !== 0) {
        return yield* StoreError.make({
          operation: "offline.checkpoint",
          cause: `${filename} is still in use: its log could not be folded in`,
        });
      }
    }),
  ).pipe(
    Effect.catchTags({
      SchemaError: (cause) => StoreError.make({ operation: "offline.checkpoint", cause }),
    }),
  );
});

/**
 * Brings `filename` to this build's schema, as the node does when it opens the store, so offline
 * writes meet the tables they are written for.
 */
export const migrate = Effect.fn("Offline.migrate")(function* (filename: string) {
  yield* Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* open(filename, false);
      yield* Effect.forEach(StoreSchema.connectionPragmas, (pragma) => sql.unsafe(pragma), {
        concurrency: 1,
        discard: true,
      });
      yield* SqliteMigrator.run({ loader: StoreSchema.migrations }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
    }),
  ).pipe(
    Effect.catchTags({
      SqlError: (error) => error.pipe(fromSqlError("offline.migrate"), Effect.fail),
      MigrationError: (cause) => StoreError.make({ operation: "offline.migrate", cause }),
    }),
  );
});

/**
 * Runs `statements` in one transaction, then folds the log back in so the file stands alone:
 * nothing is left in a WAL a later rename could separate from it.
 */
export const transact = Effect.fn("Offline.transact")(function* <A>(
  filename: string,
  statements: Effect.Effect<A, SqlError.SqlError | Schema.SchemaError, Tx>,
) {
  const result = yield* Effect.scoped(
    Effect.flatMap(open(filename, false), (sql) =>
      sql.withTransaction(provideSql(sql)(statements)),
    ),
  ).pipe(
    Effect.catchTags({
      SqlError: (error) => error.pipe(fromSqlError("offline.transact"), Effect.fail),
      SchemaError: (cause) => StoreError.make({ operation: "offline.transact", cause }),
    }),
  );
  yield* checkpoint(filename);
  return result;
});

/** Runs `statements` on a read-only connection, which a live node does not notice. */
export const read = Effect.fn("Offline.read")(function* <A>(
  filename: string,
  statements: Effect.Effect<A, SqlError.SqlError | Schema.SchemaError, ReadSql>,
) {
  return yield* Effect.scoped(
    Effect.provideServiceEffect(statements, ReadSql, Effect.map(open(filename, true), reader)),
  ).pipe(
    Effect.catchTags({
      SqlError: (error) => error.pipe(fromSqlError("offline.read"), Effect.fail),
      SchemaError: (cause) => StoreError.make({ operation: "offline.read", cause }),
    }),
  );
});

const decodeUnfinished = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String, state: Schema.String })),
);

/** Lists unfinished operations oldest-first on a read-only connection. */
export const unfinishedOperations = Effect.fn("Offline.unfinishedOperations")(function* (
  filename: string,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* open(filename, true);
      return yield* sql`
        SELECT id, kind, state FROM operation WHERE finished_at IS NULL ORDER BY created_at, id
      `.pipe(Effect.flatMap(decodeUnfinished));
    }),
  ).pipe(
    Effect.catchTags({
      SqlError: (error) => error.pipe(fromSqlError("offline.unfinishedOperations"), Effect.fail),
      SchemaError: (cause) => StoreError.make({ operation: "offline.unfinishedOperations", cause }),
    }),
  );
});
