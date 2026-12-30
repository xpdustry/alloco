import { Access, type Events, Gateway, Ids } from "@alloco/contract";
import { resourceChanged, resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { primaryOrder } from "#catalog/BuiltinVariables.ts";
import { KeyRing } from "#store/KeyRing.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Invalid, NotFound } from "#store/StoreErrors.ts";

import { redirectSql, routesSql } from "./DomainRoutes.ts";
import { GatewayCertificates } from "./GatewayCertificates.ts";
import * as Hostnames from "./Hostnames.ts";

const Instant = Schema.DateTimeUtcFromMillis;
const Bit = Schema.BooleanFromBit;

export const LastCheckJson = Schema.fromJsonString(Gateway.DomainLastCheck);

const columns = {
  id: Ids.DomainClaimId,
  unitId: Ids.UnitId,
  portId: Ids.PortId,
  projectId: Ids.ProjectId,
  orgId: Ids.OrgId,
  hostname: Schema.String,
  dnsDetail: Schema.NullOr(Schema.String),
  primary: Bit,
  /** Whether it was made primary, rather than being it by default. */
  chosen: Bit,
  createdAt: Instant,
  updatedAt: Instant,
};

const HttpClaim = Schema.Struct({
  ...columns,
  kind: Schema.Literal("http"),
  acmeState: Gateway.AcmeState,
  token: Schema.String,
  verifiedAt: Schema.NullOr(Instant),
  method: Schema.NullOr(Gateway.VerificationMethod),
  zone: Schema.NullOr(Schema.String),
  by: Schema.NullOr(Access.Actor),
  lastCheck: Schema.NullOr(LastCheckJson),
  dnsIntegrationId: Schema.NullOr(Ids.IntegrationId),
  dnsState: Schema.NullOr(Gateway.DnsState),
  originLock: Bit,
  provisionDns: Bit,
  proxied: Bit,
  routeRevision: Schema.Int,
  dnsLostAt: Schema.NullOr(Instant),
  dnsLostDetail: Schema.NullOr(Schema.String),
  redirect: Schema.NullOr(Schema.fromJsonString(Gateway.DomainRedirect)),
  routes: Schema.fromJsonString(Schema.Array(Gateway.DomainRoute)),
});
export type HttpClaim = typeof HttpClaim.Type;

const DirectClaim = Schema.Struct({
  ...columns,
  kind: Schema.Literal("direct"),
  dnsIntegrationId: Ids.IntegrationId,
  dnsState: Gateway.DnsState,
  /** Whether it holds its hostname: its zone was active at Cloudflare once. */
  held: Bit,
});
export type DirectClaim = typeof DirectClaim.Type;

export type Claim = HttpClaim | DirectClaim;

interface Where {
  readonly units?: ReadonlyArray<Ids.UnitId>;
  readonly id?: Ids.DomainClaimId;
  readonly ids?: ReadonlyArray<Ids.DomainClaimId>;
}

export const selectClaims = ({ units, id, ids }: Where) =>
  ReadSql.use((sql) =>
    sql`
      SELECT d.id, p.unit_id AS unitId, d.port_id AS portId, u.project_id AS projectId,
        j.organisation_id AS orgId, d.hostname, d.kind, d.acme_state AS acmeState,
        d.verification_token AS token, d.verified_at AS verifiedAt,
        d.verification_method AS method, d.verification_zone AS zone, d.verification_by AS by,
        d.last_check_json AS lastCheck, d.dns_integration_id AS dnsIntegrationId,
        d.dns_state AS dnsState, d.dns_detail AS dnsDetail, d.origin_lock AS originLock,
        d.dns_provision AS provisionDns, d.dns_proxied AS proxied,
        d.route_revision AS routeRevision, d.dns_lost_at AS dnsLostAt,
        d.dns_lost_detail AS dnsLostDetail, d.held_at IS NOT NULL AS held,
        ${redirectSql(sql)} AS redirect, ${routesSql(sql)} AS routes,
        d.created_at AS createdAt, d.updated_at AS updatedAt, d.primary_at IS NOT NULL AS chosen,
        d.id IS (
          SELECT q.id FROM domain_claim q JOIN unit_port r ON r.id = q.port_id
          WHERE r.unit_id = p.unit_id
          ORDER BY ${primaryOrder(sql)} LIMIT 1
        ) AS "primary"
      FROM domain_claim d
      JOIN unit_port p ON p.id = d.port_id
      JOIN unit u ON u.id = p.unit_id
      JOIN project j ON j.id = u.project_id
      WHERE ${sql.and([
        ...(units === undefined ? [] : [sql.in("p.unit_id", units)]),
        ...(id === undefined ? [] : [sql`d.id = ${id}`]),
        ...(ids === undefined ? [] : [sql.in("d.id", ids)]),
      ])}
      ORDER BY d.created_at, d.id
    `.pipe(Rows.all(Schema.Union([HttpClaim, DirectClaim]))),
  );

export const fetchClaim = (where: Where & { readonly id: Ids.DomainClaimId }) =>
  Effect.flatMap(
    selectClaims(where),
    Rows.firstOr(() => NotFound.make({ resource: where.id })),
  );

/** What `toDomain` reads besides the database. */
export type Reads = KeyRing | GatewayCertificates;

/** The TXT record that proves `hostname` to whoever holds `token`. */
export const verificationOf = (hostname: string, token: string) => ({
  name: Gateway.verificationName(hostname),
  value: `alloco-verify=${token}`,
});

/** The value of an organisation's own TXT record, the same for as long as the node keeps its key. */
export const zoneTokenOf = (org: Ids.OrgId) =>
  KeyRing.use((keys) => Effect.map(keys.hmac("alloco/domain-zone", org), Str.slice(0, 32)));

const PENDING: Gateway.DomainCertificate = {
  state: "pending",
  reason: null,
  notAfter: null,
  issuer: null,
  checkedAt: null,
};

const certificateOf = Effect.fnUntraced(function* (claim: HttpClaim) {
  const observed = yield* GatewayCertificates.use((all) => all.of(claim.hostname));
  if (claim.acmeState !== "active" || observed === undefined) return PENDING;
  const { seen } = observed;
  const checkedAt = DateTime.makeUnsafe(observed.checkedAt);
  if (seen.state !== "active") return { ...PENDING, ...seen, checkedAt };
  return { ...PENDING, ...seen, notAfter: DateTime.makeUnsafe(seen.notAfter), checkedAt };
});

export const toDomain = Effect.fnUntraced(function* (claim: Claim) {
  const { id, unitId, portId, hostname, primary, createdAt, updatedAt, dnsDetail: detail } = claim;
  const common = { id, unitId, portId, hostname, primary, createdAt, updatedAt };
  if (claim.kind === "direct") {
    const { kind, dnsIntegrationId, dnsState: state } = claim;
    const direct: Gateway.Domain = { ...common, kind, dnsIntegrationId, dns: { state, detail } };
    return direct;
  }
  const zone = Hostnames.zoneOf(hostname);
  const zoneToken = yield* zoneTokenOf(claim.orgId);
  const http: Gateway.Domain = {
    ...common,
    kind: claim.kind,
    acmeState: claim.acmeState,
    dnsIntegrationId: claim.dnsIntegrationId,
    originLock: claim.originLock,
    provisionDns: claim.provisionDns,
    proxied: claim.proxied,
    dns: claim.dnsState === null ? null : { state: claim.dnsState, detail },
    routeRevision: claim.routeRevision,
    redirect: claim.redirect,
    routes: claim.routes,
    verification: {
      ...verificationOf(hostname, claim.token),
      verifiedAt: claim.verifiedAt,
      method: claim.method,
      zone: claim.zone,
      by: claim.by,
      zoneRecord: zone === null ? null : verificationOf(zone, zoneToken),
    },
    certificate: yield* certificateOf(claim),
    dnsWarning:
      claim.dnsLostAt === null || claim.dnsLostDetail === null
        ? null
        : { since: claim.dnsLostAt, detail: claim.dnsLostDetail },
    lastCheck: claim.lastCheck,
  };
  return http;
});

export const fetchDomain = (where: Where & { readonly id: Ids.DomainClaimId }) =>
  Effect.flatMap(fetchClaim(where), toDomain);

/** A primary domain supplies `ALLOCO_DOMAIN`, so its server may need a restart. */
export const primaryMoved = (unit: Ids.UnitId, now: number) =>
  resourceChanged({
    scope: Access.unitScope(unit),
    resourceId: unit,
    revision: null,
    kind: "unit",
    now,
  });

export const claimsGone = (
  claims: ReadonlyArray<{ readonly id: Ids.DomainClaimId; readonly unitId: Ids.UnitId }>,
  now: number,
) => [
  ...Arr.map(claims, ({ id, unitId }) =>
    resourceDeleted({ scope: Access.unitScope(unitId), resourceId: id, now }),
  ),
  ...Arr.map(Arr.dedupe(Arr.map(claims, ({ unitId }) => unitId)), (unit) =>
    primaryMoved(unit, now),
  ),
];

export const domainChanged = (
  domain: Pick<Gateway.Domain, "id" | "unitId" | "hostname"> &
    (
      | { readonly kind: "direct" }
      | Pick<Gateway.HttpDomain, "kind" | "routeRevision" | "acmeState">
    ),
  now: number,
): Events.EventDraft =>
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
