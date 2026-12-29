/** What the updater and `alloco recover` do to a database no node runs on. */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type { SqlClient, SqlError } from "effect/sql";

import { ReadSql, reader } from "./ReadSql.ts";
import * as Sqlite from "./Sqlite.ts";
import { StoreError, toStoreFailure } from "./StoreErrors.ts";
import { migrate as migrations, setPragmas } from "./WriteDb.ts";
import { type Tx, provideSql } from "./WriteSql.ts";

type Failure = SqlError.SqlError | Schema.SchemaError | StoreError;

/** Runs `use` on a connection of its own, naming `operation` in what fails. */
const connected = <A>(
  operation: string,
  filename: string,
  options: { readonly readonly: boolean },
  use: (sql: SqlClient.SqlClient) => Effect.Effect<A, Failure, Scope.Scope>,
) =>
  Effect.scoped(Effect.flatMap(Sqlite.open(filename, options), use)).pipe(
    Effect.catchTags({
      SqlError: (error) => Effect.fail(toStoreFailure(operation, error)),
      SchemaError: (cause) => StoreError.make({ operation, cause }),
      StoreError: (cause) => StoreError.make({ operation, cause }),
    }),
  );

const decodeCheckpoint = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ busy: Schema.Int })]),
);

/** Folds the log into the database file, so it stands alone. Fails while anything holds it. */
export const checkpoint = Effect.fn("Offline.checkpoint")(function* (filename: string) {
  const operation = "offline.checkpoint";
  const [{ busy }] = yield* connected(operation, filename, { readonly: false }, (sql) =>
    Effect.flatMap(sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)"), decodeCheckpoint),
  );
  if (busy !== 0) {
    const cause = `${filename} is still in use: its log could not be folded in`;
    return yield* StoreError.make({ operation, cause });
  }
});

/** Brings `filename` to this build's schema, as a node does when it opens it. */
export const migrate = Effect.fn("Offline.migrate")(function* (filename: string) {
  yield* connected("offline.migrate", filename, { readonly: false }, (sql) =>
    Effect.andThen(setPragmas(sql), migrations(sql)),
  );
});

/** Runs `statements` in one transaction, then folds the log back in: a rename could lose it. */
export const transact = Effect.fn("Offline.transact")(function* <A>(
  filename: string,
  statements: Effect.Effect<A, Failure, Tx>,
) {
  const result = yield* connected("offline.transact", filename, { readonly: false }, (sql) =>
    sql.withTransaction(provideSql(sql)(statements)),
  );
  yield* checkpoint(filename);
  return result;
});

/** Runs `statements` on a read-only connection, which a live node does not notice. */
export const read = <A>(filename: string, statements: Effect.Effect<A, Failure, ReadSql>) =>
  connected("offline.read", filename, { readonly: true }, (sql) =>
    Effect.provideService(statements, ReadSql, reader(sql)),
  );

const decodeUnfinished = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String, state: Schema.String })),
);

/** The operations that did not end, oldest first. */
export const unfinishedOperations = (filename: string) =>
  read(
    filename,
    ReadSql.use(
      (sql) => sql`
        SELECT id, kind, state FROM operation WHERE finished_at IS NULL ORDER BY created_at, id
      `,
    ).pipe(Effect.flatMap(decodeUnfinished)),
  );
