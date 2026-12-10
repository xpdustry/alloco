import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

const statements: ReadonlyArray<string> = [
  // What Cloudflare last said of a `cloudflare` integration's zone through its token: the zone's
  // status there (`active`, `pending`, ...), or `unseen` once the token read no such zone. NULL
  // until Cloudflare was first asked, as on every integration made before this migration.
  `ALTER TABLE integration ADD COLUMN zone_status TEXT`,
  // When it said so.
  `ALTER TABLE integration ADD COLUMN zone_status_at INTEGER`,

  // When Cloudflare was seen to call a `direct` claim's zone active through its integration: from
  // then on the claim holds its hostname, and alloco writes its records. NULL until then, as on
  // every `direct` claim made before this migration: naming a zone in an integration showed
  // nothing, so each waits until its zone is seen active.
  `ALTER TABLE domain_claim ADD COLUMN held_at INTEGER CHECK (held_at IS NULL OR kind = 'direct')`,
  // A hostname is held by one verified `http` claim or one `direct` claim whose zone was active.
  `DROP INDEX domain_claim_held_hostname`,
  `CREATE UNIQUE INDEX domain_claim_held_hostname ON domain_claim (hostname)
   WHERE verified_at IS NOT NULL OR held_at IS NOT NULL`,
  // A `direct` claim that waits keeps no other claim off its hostname, as an unverified `http` one.
  `DROP TRIGGER domain_claim_direct_exclusive`,
];

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), {
    concurrency: 1,
    discard: true,
  });
});
