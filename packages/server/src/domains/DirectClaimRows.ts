import { Gateway, Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import type { CloudflareZone } from "./DomainProof.ts";

const ClaimRow = Schema.Struct({
  id: Ids.DomainClaimId,
  unit_id: Ids.UnitId,
  project_id: Ids.ProjectId,
  organisation_id: Ids.OrgId,
  hostname: Schema.String,
  held_at: Schema.NullOr(Schema.Int),
  dns_state: Gateway.DnsState,
  dns_detail: Schema.NullOr(Schema.String),
  integration_id: Ids.IntegrationId,
  integration_name: Schema.String,
  zone: Schema.String,
  revision: Schema.Int,
  credential: Schema.NullOr(Ids.SecretVersionId),
});

export interface Claim {
  readonly id: Ids.DomainClaimId;
  readonly unit: Ids.UnitId;
  readonly project: Ids.ProjectId;
  readonly org: Ids.OrgId;
  readonly hostname: string;
  readonly held: boolean;
  readonly dns: Gateway.DnsProvisioning;
  readonly zone: string;
  readonly integration: Ids.IntegrationId;
  readonly through: CloudflareZone | null;
}

export const find = (id: Ids.DomainClaimId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT d.id, p.unit_id, u.project_id, j.organisation_id, d.hostname, d.held_at,
        d.dns_state, d.dns_detail, i.id AS integration_id, i.name AS integration_name,
        i.address AS zone, i.revision, i.credential_secret_version_id AS credential
      FROM domain_claim d
      JOIN unit_port p ON p.id = d.port_id
      JOIN unit u ON u.id = p.unit_id
      JOIN project j ON j.id = u.project_id
      JOIN integration i ON i.id = d.dns_integration_id
      WHERE d.id = ${id} AND d.kind = 'direct'
    `.pipe(
      Rows.oneOption(ClaimRow),
      Effect.map(
        Option.map((row): Claim => ({
          id: row.id,
          unit: row.unit_id,
          project: row.project_id,
          org: row.organisation_id,
          hostname: row.hostname,
          held: row.held_at !== null,
          dns: { state: row.dns_state, detail: row.dns_detail },
          zone: row.zone,
          integration: row.integration_id,
          through:
            row.credential === null
              ? null
              : {
                  id: row.integration_id,
                  name: row.integration_name,
                  zone: row.zone,
                  revision: row.revision,
                  credential: row.credential,
                },
        })),
      ),
    ),
  );

const ZoneRow = Schema.Struct({
  id: Ids.IntegrationId,
  name: Schema.String,
  zone: Schema.String,
  revision: Schema.Int,
  credential: Ids.SecretVersionId,
});

/** The zone of a Cloudflare integration that has a token. */
export const zoneOf = (id: Ids.IntegrationId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id, name, address AS zone, revision, credential_secret_version_id AS credential
      FROM integration WHERE id = ${id}
    `.pipe(Rows.one(ZoneRow)),
  );

/** Every `direct` claim that does not hold its hostname yet. */
export const waiting = ReadSql.use((sql) =>
  sql`
    SELECT id FROM domain_claim WHERE kind = 'direct' AND held_at IS NULL ORDER BY id
  `.pipe(Rows.all(Schema.Struct({ id: Ids.DomainClaimId }))),
);

/**
 * Has a waiting claim hold its hostname from `now` on. Records that said why it waited start over
 * as `pending`; those that said nothing stand as they are.
 */
export const hold = (id: Ids.DomainClaimId, now: number) =>
  WriteSql.use(
    (sql) => sql`
      UPDATE domain_claim
      SET held_at = ${now}, dns_detail = NULL,
        dns_state = CASE WHEN dns_detail IS NULL THEN dns_state ELSE 'pending' END,
        updated_at = CASE WHEN dns_detail IS NULL THEN updated_at ELSE ${now} END
      WHERE id = ${id} AND kind = 'direct' AND held_at IS NULL
    `,
  );

/** Says why a waiting claim still waits. */
export const wait = (id: Ids.DomainClaimId, standing: Gateway.DnsProvisioning, now: number) =>
  WriteSql.use(
    (sql) => sql`
      UPDATE domain_claim
      SET dns_state = ${standing.state}, dns_detail = ${standing.detail}, updated_at = ${now}
      WHERE id = ${id} AND kind = 'direct' AND held_at IS NULL
    `,
  );
