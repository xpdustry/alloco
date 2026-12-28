import { Access, type Events, Gateway, Ids } from "@alloco/contract";
import { resourceChanged, resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { primaryOrder } from "#catalog/BuiltinVariables.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Invalid } from "#store/StoreErrors.ts";

import { verificationOf } from "./DnsRecords.ts";
import * as Zones from "./DnsZones.ts";
import * as DomainRoutes from "./DomainRoutes.ts";
import { type Observed } from "./GatewayCertificates.ts";

/** Tracks changes to a unit's primary domain (`ALLOCO_DOMAIN` / `ALLOCO_URL`), which require a restart. */
export interface PrimaryChange {
  readonly before: string | null;
  readonly after: string | null;
  readonly changed: boolean;
}

const LastCheckJson = Schema.fromJsonString(Gateway.DomainLastCheck);

export const encodeLastCheck = Schema.encodeEffect(LastCheckJson);

const domainColumns = {
  id: Ids.DomainClaimId,
  unit_id: Ids.UnitId,
  port_id: Ids.PortId,
  hostname: Schema.String,
  dns_detail: Schema.NullOr(Schema.String),
  created_at: Schema.Int,
  updated_at: Schema.Int,
  primary_at: Schema.NullOr(Schema.Int),
  is_primary: Schema.Literals([0, 1]),
};

const HttpRow = Schema.Struct({
  ...domainColumns,
  project_id: Ids.ProjectId,
  organisation_id: Ids.OrgId,
  kind: Schema.Literal("http"),
  verification_token: Schema.String,
  verified_at: Schema.NullOr(Schema.Int),
  verification_method: Schema.NullOr(Gateway.VerificationMethod),
  verification_zone: Schema.NullOr(Schema.String),
  verification_by: Schema.NullOr(Access.Actor),
  last_check: Schema.NullOr(LastCheckJson),
  acme_state: Gateway.AcmeState,
  dns_integration_id: Schema.NullOr(Ids.IntegrationId),
  origin_lock: Schema.Literals([0, 1]),
  route_revision: Schema.Int,
  dns_lost_at: Schema.NullOr(Schema.Int),
  dns_lost_detail: Schema.NullOr(Schema.String),
  dns_provision: Schema.Literals([0, 1]),
  dns_proxied: Schema.Literals([0, 1]),
  dns_state: Schema.NullOr(Gateway.DnsState),
  ...DomainRoutes.RoutingColumns,
});

export type HttpRow = typeof HttpRow.Type;

const DirectRow = Schema.Struct({
  ...domainColumns,
  kind: Schema.Literal("direct"),
  dns_integration_id: Ids.IntegrationId,
  dns_state: Gateway.DnsState,
});

type DirectRow = typeof DirectRow.Type;

const DomainRow = Schema.Union([HttpRow, DirectRow]);

export type DomainRow = typeof DomainRow.Type;

export const ClaimIdRow = Schema.Struct({ id: Ids.DomainClaimId });

/** The organisation's own TXT record at the apex of the hostname's zone; `null` on a public suffix. */
const zoneRecordOf = (hostname: string, token: string) => {
  const zone = Zones.of(hostname);
  return zone === null ? null : verificationOf(zone, token);
};

const verificationOfRow = (row: HttpRow, zoneToken: string): Gateway.DomainVerification => ({
  ...verificationOf(row.hostname, row.verification_token),
  verifiedAt: row.verified_at === null ? null : DateTime.makeUnsafe(row.verified_at),
  method: row.verification_method,
  zone: row.verification_zone,
  by: row.verification_by,
  zoneRecord: zoneRecordOf(row.hostname, zoneToken),
});

const PENDING: Gateway.DomainCertificate = {
  state: "pending",
  reason: null,
  notAfter: null,
  issuer: null,
  checkedAt: null,
};

const certificateOf = (row: HttpRow, observed: Observed | undefined): Gateway.DomainCertificate => {
  if (row.acme_state !== "active" || observed === undefined) return PENDING;
  const { seen } = observed;
  const checkedAt = DateTime.makeUnsafe(observed.checkedAt);
  switch (seen.state) {
    case "active":
      return {
        state: "active",
        reason: null,
        notAfter: DateTime.makeUnsafe(seen.notAfter),
        issuer: seen.issuer,
        checkedAt,
      };
    case "failed":
      return { ...PENDING, state: "failed", reason: seen.reason, checkedAt };
    case "pending":
      return { ...PENDING, checkedAt };
  }
};

/** What a domain's row cannot say of it: its certificate, its organisation's token, and when it was last checked. */
interface Beside {
  readonly observed: Observed | undefined;
  readonly zoneToken: string;
  readonly checkedAt: number | undefined;
}

/** The stored check, as of the latest one that found the same. */
const storedCheckOf = (row: HttpRow, checkedAt: number | undefined) =>
  row.last_check === null || checkedAt === undefined
    ? row.last_check
    : { ...row.last_check, checkedAt: DateTime.makeUnsafe(checkedAt) };

export const httpDomainOf = (
  row: HttpRow,
  { observed, zoneToken, checkedAt }: Beside,
): Gateway.HttpDomain => ({
  id: row.id,
  unitId: row.unit_id,
  portId: row.port_id,
  hostname: row.hostname,
  kind: "http",
  acmeState: row.acme_state,
  dnsIntegrationId: row.dns_integration_id,
  originLock: row.origin_lock === 1,
  provisionDns: row.dns_provision === 1,
  proxied: row.dns_proxied === 1,
  dns: row.dns_state === null ? null : { state: row.dns_state, detail: row.dns_detail },
  routeRevision: row.route_revision,
  primary: row.is_primary === 1,
  ...DomainRoutes.routingOf(row),
  verification: verificationOfRow(row, zoneToken),
  certificate: certificateOf(row, observed),
  dnsWarning:
    row.dns_lost_at === null || row.dns_lost_detail === null
      ? null
      : { since: DateTime.makeUnsafe(row.dns_lost_at), detail: row.dns_lost_detail },
  lastCheck: storedCheckOf(row, checkedAt),
  createdAt: DateTime.makeUnsafe(row.created_at),
  updatedAt: DateTime.makeUnsafe(row.updated_at),
});

export const directDomainOf = (row: DirectRow): Gateway.DirectDomain => ({
  id: row.id,
  unitId: row.unit_id,
  portId: row.port_id,
  hostname: row.hostname,
  kind: "direct",
  dnsIntegrationId: row.dns_integration_id,
  dns: { state: row.dns_state, detail: row.dns_detail },
  primary: row.is_primary === 1,
  createdAt: DateTime.makeUnsafe(row.created_at),
  updatedAt: DateTime.makeUnsafe(row.updated_at),
});

export interface Where {
  readonly unit?: Ids.UnitId;
  readonly id?: Ids.DomainClaimId;
}

const rowsWhere = (where: Where & { readonly kind?: Gateway.Domain["kind"] }) =>
  ReadSql.use(
    (sql) => sql`
      SELECT d.id, p.unit_id, u.project_id, j.organisation_id, d.port_id, d.hostname, d.kind,
        d.verification_token, d.verified_at, d.verification_method, d.verification_zone,
        d.verification_by, d.last_check_json AS last_check,
        d.acme_state, d.dns_integration_id, d.origin_lock, d.route_revision,
        d.dns_lost_at, d.dns_lost_detail, d.dns_provision, d.dns_proxied, d.dns_state, d.dns_detail,
        ${DomainRoutes.routingSql(sql)}, d.created_at, d.updated_at, d.primary_at,
        d.id IS (
          SELECT q.id FROM domain_claim q JOIN unit_port r ON r.id = q.port_id
          WHERE r.unit_id = p.unit_id
          ORDER BY ${primaryOrder(sql)} LIMIT 1
        ) AS is_primary
      FROM domain_claim d JOIN unit_port p ON p.id = d.port_id
      JOIN unit u ON u.id = p.unit_id
      JOIN project j ON j.id = u.project_id
      WHERE ${sql.and([
        ...(where.unit === undefined ? [] : [sql`p.unit_id = ${where.unit}`]),
        ...(where.id === undefined ? [] : [sql`d.id = ${where.id}`]),
        ...(where.kind === undefined ? [] : [sql`d.kind = ${where.kind}`]),
      ])}
      ORDER BY d.created_at, d.id
    `,
  );

export const selectRows = (where: Where) => rowsWhere(where).pipe(Rows.all(DomainRow));

export const selectHttpRows = (where: Where) =>
  rowsWhere({ ...where, kind: "http" }).pipe(Rows.all(HttpRow));

export const primaryChange = (before: string | null, after: string | null): PrimaryChange => ({
  before,
  after,
  changed: before !== after,
});

// Template inputs affect the restart indicator returned by unit reads.
export const primaryEvents = (unit: Ids.UnitId, changed: boolean, now: number) =>
  changed
    ? [
        resourceChanged({
          scope: Access.unitScope(unit),
          resourceId: unit,
          revision: null,
          kind: "unit",
          now,
        }),
      ]
    : [];

export const waitingClaimsGone = (
  rows: ReadonlyArray<{ readonly id: Ids.DomainClaimId; readonly unit_id: Ids.UnitId }>,
  now: number,
) => [
  ...Arr.map(rows, (row) =>
    resourceDeleted({ scope: Access.unitScope(row.unit_id), resourceId: row.id, now }),
  ),
  ...Arr.flatMap(Arr.dedupe(Arr.map(rows, (row) => row.unit_id)), (unit) =>
    primaryEvents(unit, true, now),
  ),
];

export const domainChanged = (domain: Gateway.Domain, now: number): Events.EventDraft =>
  domain.kind === "direct"
    ? resourceChanged({
        scope: Access.unitScope(domain.unitId),
        resourceId: domain.id,
        revision: null,
        kind: "domain",
        now,
      })
    : {
        type: "domain.changed",
        at: DateTime.makeUnsafe(now),
        scope: Access.unitScope(domain.unitId),
        resourceId: domain.id,
        revision: domain.routeRevision,
        data: { hostname: domain.hostname, state: domain.acmeState },
      };

export const invalid = (hostname: string, detail: string) =>
  Invalid.make({ code: "invalid_domain", detail: `${hostname}: ${detail}` });

export const waitingClaims = (org?: Ids.OrgId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT d.id FROM domain_claim d
      JOIN unit_port p ON p.id = d.port_id
      JOIN unit u ON u.id = p.unit_id
      JOIN project j ON j.id = u.project_id
      WHERE d.kind = 'http' AND d.acme_state = 'waiting_for_dns'
        ${org === undefined ? sql`` : sql`AND j.organisation_id = ${org}`}
      ORDER BY d.id
    `.pipe(Rows.all(ClaimIdRow)),
  );
