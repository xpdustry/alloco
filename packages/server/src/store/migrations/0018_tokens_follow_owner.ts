import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE token ADD COLUMN follows_owner INTEGER NOT NULL DEFAULT 0
      CHECK (follows_owner = 0 OR (follows_owner = 1 AND expires_at IS NOT NULL))
  `;
});
