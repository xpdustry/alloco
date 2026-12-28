import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE operation ADD COLUMN abandon_requested_at INTEGER
    CHECK (abandon_requested_at IS NULL OR state = 'needs_attention')`;
});
