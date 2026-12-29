import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/** Since when alloco holds a run paused that is not ready yet; `NULL` once its deadline moved. */
export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE run ADD COLUMN paused_at INTEGER`;
});
