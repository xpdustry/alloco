import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/**
 * When an `http` domain was made its unit's primary domain. The unit's primary is the one made so
 * last, else its earliest `http` domain, as before.
 */
export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE domain_claim ADD COLUMN primary_at INTEGER CHECK (primary_at IS NULL OR kind = 'http')`;
});
