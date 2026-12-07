/** Offline `alloco.db` utilities for the updater and `alloco recover`. Opens without running migrations. */
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import * as Effect from "effect/Effect";
import { Reactivity } from "effect/reactivity";
import * as Schema from "effect/Schema";

import { fromSqlError, StoreError } from "./Errors.ts";
import { BUSY_TIMEOUT_MILLIS } from "./WriteDb.ts";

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
        SELECT id, kind, state FROM operations WHERE finished_at IS NULL ORDER BY created_at, id
      `.pipe(Effect.flatMap(decodeUnfinished));
    }),
  ).pipe(
    Effect.catchTags({
      SqlError: (error) => error.pipe(fromSqlError("offline.unfinishedOperations"), Effect.fail),
      SchemaError: (cause) => StoreError.make({ operation: "offline.unfinishedOperations", cause }),
    }),
  );
});
