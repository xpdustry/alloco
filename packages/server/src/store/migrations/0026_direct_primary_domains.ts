import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

const statements: ReadonlyArray<string> = [
  // A `direct` domain can be its unit's primary too. SQLite drops no CHECK from a column in place,
  // so `primary_at` is copied to one without it, which then takes its name.
  `ALTER TABLE domain_claim ADD COLUMN primary_since INTEGER`,
  `UPDATE domain_claim SET primary_since = primary_at WHERE primary_at IS NOT NULL`,
  `ALTER TABLE domain_claim DROP COLUMN primary_at`,
  `ALTER TABLE domain_claim RENAME COLUMN primary_since TO primary_at`,
];

/**
 * Lets a domain of either kind be made its unit's primary. The unit's primary is the one made so
 * last, else its earliest `http` domain, as before, else its earliest `direct` one.
 */
export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), {
    concurrency: 1,
    discard: true,
  });
});
