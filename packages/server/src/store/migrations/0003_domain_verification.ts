import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Tldts from "tldts";

const statements: ReadonlyArray<string> = [
  // How a claim came to be verified; NULL until it is. Claims verified before this migration
  // proved themselves with their TXT record, the only way there was.
  `ALTER TABLE domain_claim ADD COLUMN verification_method TEXT CHECK (verification_method IN
     ('txt', 'cloudflare', 'zone', 'org_override', 'first_claim', 'manual'))`,
  // What the method rested on: the proven zone, the Cloudflare zone, or the exempt name.
  `ALTER TABLE domain_claim ADD COLUMN verification_zone TEXT`,
  // The node admin who verified it without proof, as history names an actor.
  `ALTER TABLE domain_claim ADD COLUMN verification_by TEXT`,
  `ALTER TABLE domain_claim ADD COLUMN last_check_json TEXT
     CHECK (last_check_json IS NULL OR json_valid(last_check_json))`,
  `UPDATE domain_claim SET verification_method = 'txt' WHERE verified_at IS NOT NULL`,
  // A verified claim no longer answers for its TXT record: drop the warnings that said it was gone.
  `UPDATE domain_claim SET dns_lost_at = NULL, dns_lost_detail = NULL
   WHERE dns_lost_detail = 'The verification TXT record is gone.'`,

  // A zone (registrable domain) one organisation proved at its apex: its claims beneath it need
  // no proof of their own, and no other organisation takes a name there without one.
  `CREATE TABLE domain_zone (
    zone TEXT PRIMARY KEY,
    organisation_id TEXT NOT NULL REFERENCES organisation (id),
    verified_at INTEGER NOT NULL
  ) STRICT`,
  `CREATE INDEX domain_zone_organisation ON domain_zone (organisation_id)`,

  // A node admin's lift of domain verification for one organisation: all of its claims, or the
  // listed names and everything beneath them.
  `CREATE TABLE domain_verification_override (
    organisation_id TEXT PRIMARY KEY REFERENCES organisation (id),
    exempt TEXT NOT NULL CHECK (exempt IN ('none', 'all', 'listed')),
    hostnames_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(hostnames_json)),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    updated_at INTEGER NOT NULL,
    CHECK (exempt = 'listed' OR hostnames_json = '[]')
  ) STRICT`,
  `CREATE TRIGGER organisation_retire_domains AFTER UPDATE OF deleted_at ON organisation
   WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
   BEGIN
     DELETE FROM domain_zone WHERE organisation_id = NEW.id;
     DELETE FROM domain_verification_override WHERE organisation_id = NEW.id;
   END`,

  // Revision of settings_json's `domains` key.
  `ALTER TABLE installation ADD COLUMN domain_settings_revision INTEGER NOT NULL DEFAULT 1
     CHECK (domain_settings_revision >= 1)`,
];

const VerifiedRows = Schema.Array(
  Schema.Struct({
    hostname: Schema.String,
    organisation_id: Schema.String,
    verified_at: Schema.Int,
  }),
);

/** The registrable domain `hostname` is the apex of (itself, or its wildcard's base), if it is one. */
const apexOf = (hostname: string) => {
  const bare = hostname.replace(/^\*\./u, "");
  const zone = Tldts.getDomain(bare, { allowPrivateDomains: true, validateHostname: false });
  return zone === bare ? zone : null;
};

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), {
    concurrency: 1,
    discard: true,
  });
  // A claim verified at a zone's apex published its TXT record there: its organisation proved the
  // zone, as a claim verified from now on records. The public suffix list read is this build's.
  const verified = yield* sql`
    SELECT d.hostname, j.organisation_id, d.verified_at
    FROM domain_claim d
    JOIN unit_port p ON p.id = d.port_id
    JOIN unit u ON u.id = p.unit_id
    JOIN project j ON j.id = u.project_id
    JOIN organisation o ON o.id = j.organisation_id
    WHERE d.kind = 'http' AND d.verified_at IS NOT NULL AND o.deleted_at IS NULL
    ORDER BY d.verified_at, d.id
  `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(VerifiedRows)), Effect.orDie);
  for (const claim of verified) {
    const zone = apexOf(claim.hostname);
    if (zone !== null) {
      yield* sql`
        INSERT INTO domain_zone (zone, organisation_id, verified_at)
        VALUES (${zone}, ${claim.organisation_id}, ${claim.verified_at})
        ON CONFLICT (zone) DO NOTHING
      `;
    }
  }
});
