import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

const statements: ReadonlyArray<string> = [
  `ALTER TABLE integration ADD COLUMN zone_status TEXT`,
  `ALTER TABLE integration ADD COLUMN zone_status_at INTEGER`,
  `ALTER TABLE domain_claim ADD COLUMN held_at INTEGER CHECK (held_at IS NULL OR kind = 'direct')`,
  `DROP INDEX domain_claim_held_hostname`,
  `CREATE UNIQUE INDEX domain_claim_held_hostname ON domain_claim (hostname)
   WHERE verified_at IS NOT NULL OR held_at IS NOT NULL`,
  `DROP TRIGGER domain_claim_direct_exclusive`,
];

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), {
    concurrency: 1,
    discard: true,
  });
});
