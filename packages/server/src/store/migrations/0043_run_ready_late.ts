import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/** When the run was found not ready past its readiness timeout; `NULL` if it never was. */
export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE run ADD COLUMN ready_late_at INTEGER`;
});
