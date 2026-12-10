import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

// The limits the node enforced when this migration was written, kept here so it never changes.
const MAX_ENTRIES = 64;
const MAX_HOSTNAME = 253;

const statements: ReadonlyArray<string> = [
  // The domains a node admin approved for one organisation: exact hostnames, and `*.` suffixes
  // standing for every name beneath them. Its claims of them are verified without proof.
  `CREATE TABLE domain_approval (
    organisation_id TEXT PRIMARY KEY REFERENCES organisation (id),
    hostnames_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(hostnames_json)),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    updated_at INTEGER NOT NULL
  ) STRICT`,
  `DROP TRIGGER organisation_retire_domains`,
  `CREATE TRIGGER organisation_retire_domains AFTER UPDATE OF deleted_at ON organisation
   WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
   BEGIN
     DELETE FROM domain_zone WHERE organisation_id = NEW.id;
     DELETE FROM domain_approval WHERE organisation_id = NEW.id;
   END`,
  // The node-wide `first_claim_wins` policy is gone: claims it verified stay verified, and the
  // claims still waiting need a proof like any other.
  `UPDATE installation
   SET settings_json = json_remove(settings_json, '$.domains.domainVerification')
   WHERE json_type(settings_json, '$.domains') = 'object'`,
];

const OverrideRows = Schema.Array(
  Schema.Struct({
    organisation_id: Schema.String,
    exempt: Schema.Literals(["none", "all", "listed"]),
    hostnames: Schema.fromJsonString(Schema.Array(Schema.String)),
    revision: Schema.Int,
    updated_at: Schema.Int,
  }),
);

const encodeHostnames = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), {
    concurrency: 1,
    discard: true,
  });
  // An exemption of listed names stood for each name and every name beneath it: it becomes the
  // name and its wildcard. An exemption of the whole organisation approves nothing: claims it
  // verified stay verified, as under `first_claim_wins`. The revision carries on, so a client
  // still holding the old one is refused.
  const overrides = yield* sql`
    SELECT organisation_id, exempt, hostnames_json AS hostnames, revision, updated_at
    FROM domain_verification_override ORDER BY organisation_id
  `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(OverrideRows)), Effect.orDie);
  for (const override of overrides) {
    const listed = override.exempt === "listed" ? override.hostnames : [];
    const wanted = [...listed, ...listed.map((hostname) => `*.${hostname}`)];
    // Kept within what the node accepts, the names themselves before their wildcards.
    const kept = wanted.filter((hostname) => hostname.length <= MAX_HOSTNAME).slice(0, MAX_ENTRIES);
    const dropped = wanted.filter((hostname) => !kept.includes(hostname));
    if (dropped.length > 0) {
      yield* Effect.logWarning(
        `Approved domains of ${override.organisation_id} dropped while migrating its exemptions`,
      ).pipe(Effect.annotateLogs({ dropped }));
    }
    const hostnames = kept.toSorted();
    const json = yield* Effect.orDie(encodeHostnames(hostnames));
    yield* sql`
      INSERT INTO domain_approval (organisation_id, hostnames_json, revision, updated_at)
      VALUES (${override.organisation_id}, ${json}, ${override.revision + 1}, ${override.updated_at})
    `;
  }
  yield* sql.unsafe(`DROP TABLE domain_verification_override`);
});
