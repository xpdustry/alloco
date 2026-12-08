import { Access, type Catalog, type Events, type Gateway, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import {
  Authorizer,
  type ReadFailure,
  type RunFailure,
  type RunOptions,
  type Seen,
} from "#access/Authorizer.ts";
import type { Forbidden } from "#access/Errors.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as Crypto from "#crypto/Crypto.ts";
import { resourceChanged, resourceDeleted } from "#events/Drafts.ts";
import { GatewayCertificates, type Observed } from "#gateway/Certificates.ts";
import type { AcmeState } from "#gateway/Config.ts";
import { RouteSignal } from "#gateway/RouteSignal.ts";
import * as GatewaySettings from "#gateway/Settings.ts";
import type { CommitFailure } from "#store/Commit.ts";
import { type StoreFailure, NotFound, Conflict, Invalid } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";

import { DnsCheck } from "./DnsCheck.ts";
import { DnsRecords, type DnsState, verificationOf } from "./DnsRecords.ts";
import { type DnsLookupFailed } from "./Errors.ts";
import * as Hostnames from "./Hostnames.ts";
import { requireCloudflareZone } from "./Integrations.ts";
import { fetchUnit, selectPorts, unitIn } from "./UnitRows.ts";

type DnsProvisioning = { readonly state: DnsState; readonly detail: string | null };

interface HttpDomain {
  readonly id: Ids.DomainClaimId;
  readonly unitId: Ids.UnitId;
  readonly portId: Ids.PortId;
  readonly hostname: string;
  readonly kind: "http";
  readonly acmeState: AcmeState;
  readonly dnsIntegrationId: Ids.IntegrationId | null;
  readonly originLock: boolean;
  readonly provisionDns: boolean;
  readonly proxied: boolean;
  readonly dns: DnsProvisioning | null;
  readonly routeRevision: number;
  readonly verification: Verification;
  readonly certificate: Gateway.DomainCertificate;
  /** Set while an active claim's DNS no longer points here or its verification TXT record is missing. */
  readonly dnsWarning: { readonly since: DateTime.Utc; readonly detail: string } | null;
  readonly createdAt: DateTime.Utc;
  readonly updatedAt: DateTime.Utc;
}

/** A published TCP or UDP port's hostname: only its DNS-only A/AAAA records, kept at Cloudflare. */
interface DirectDomain {
  readonly id: Ids.DomainClaimId;
  readonly unitId: Ids.UnitId;
  readonly portId: Ids.PortId;
  readonly hostname: string;
  readonly kind: "direct";
  readonly dnsIntegrationId: Ids.IntegrationId;
  readonly dns: DnsProvisioning;
  readonly createdAt: DateTime.Utc;
  readonly updatedAt: DateTime.Utc;
}

type Domain = HttpDomain | DirectDomain;

/**
 * TXT record proving DNS ownership. Unverified claims do not block other projects from claiming
 * the same hostname; the first project to verify wins and drops competing unverified claims.
 */
interface Verification {
  readonly name: string;
  readonly value: string;
  readonly verifiedAt: DateTime.Utc | null;
}

interface DomainClaim {
  readonly portId: Ids.PortId;
  readonly hostname: string;
  /** Organisation Cloudflare integration used for DNS-01 issuance (required for wildcards). */
  readonly dnsIntegrationId?: Ids.IntegrationId | null;
  readonly originLock?: boolean;
  /** Has alloco keep the name's A/AAAA and verification TXT records through the integration. */
  readonly provisionDns?: boolean;
  /** Serves the provisioned address records through Cloudflare's edge. */
  readonly proxied?: boolean;
}

interface DomainUpdate {
  readonly dnsIntegrationId?: Ids.IntegrationId | null;
  readonly originLock?: boolean;
  readonly provisionDns?: boolean;
  readonly proxied?: boolean;
}

/** Tracks changes to a unit's primary domain (`ALLOCO_DOMAIN` / `ALLOCO_URL`), which require a restart. */
interface PrimaryChange {
  readonly before: string | null;
  readonly after: string | null;
  readonly changed: boolean;
}

type ClaimFailure = Conflict | NotFound | Invalid;

interface Shape {
  readonly list: (
    principal: Principal,
    unit: Ids.UnitId,
  ) => Effect.Effect<Seen<ReadonlyArray<Domain>>, ReadFailure<Forbidden | NotFound>>;
  /**
   * Claims a hostname on an HTTP port in `waiting_for_dns` state and queues an immediate DNS
   * verification check; on any other port, claims a `direct` domain and queues a DNS record pass.
   */
  readonly claim: (
    principal: Principal,
    unit: Ids.UnitId,
    input: DomainClaim,
    options?: RunOptions,
  ) => Effect.Effect<
    { readonly domain: Domain; readonly primary: PrimaryChange },
    RunFailure<ClaimFailure>
  >;
  readonly update: (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
    input: DomainUpdate,
    options?: RunOptions,
  ) => Effect.Effect<Domain, RunFailure<ClaimFailure>>;
  readonly release: (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
    options?: RunOptions,
  ) => Effect.Effect<PrimaryChange, RunFailure<NotFound>>;
  /**
   * Queues an immediate DNS check for `id`, and a pass over provisioned records, instead of waiting.
   * A `direct` domain whose records are in `conflict` or `failed` goes back to `pending` first.
   */
  readonly retry: (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
    options?: RunOptions,
  ) => Effect.Effect<Domain, RunFailure<NotFound>>;
  /**
   * Checks DNS and TXT ownership for `id`. Activates waiting claims (deleting competing unverified
   * claims); updates `dnsWarning` on active claims without removing their route.
   */
  readonly checkDns: (
    id: Ids.DomainClaimId,
  ) => Effect.Effect<AcmeState, NotFound | DnsLookupFailed | StoreFailure | CommitFailure>;
  /** Checks all `waiting_for_dns` claims and returns how many transitioned to `active`. */
  readonly checkWaiting: Effect.Effect<number, StoreFailure | CommitFailure>;
  /** Checks all `active` claims and returns how many carry a `dnsWarning`. */
  readonly checkServed: Effect.Effect<number, StoreFailure | CommitFailure>;
  /**
   * Node admin only. Reserves the panel hostname, with the DNS integration and origin lock asked
   * (omitted ones are kept, all cleared with the hostname); fails with `Conflict` if a verified
   * claim overlaps it.
   */
  readonly setPanelHostname: (
    principal: Principal,
    input: Gateway.PanelHostname,
    options?: RunOptions,
  ) => Effect.Effect<number, RunFailure<Conflict | Invalid | NotFound>>;
  readonly panelHostname: Effect.Effect<string | null>;
}

export class Domains extends Context.Service<Domains, Shape>()("alloco/catalog/Domains") {}

/** Stand-in subdomain used to probe A/AAAA records for wildcard claims. */
const WILDCARD_PROBE = "alloco-dns-check";
const SERVED_CHECK_EVERY = Duration.minutes(15);
const DNS_MOVED = "DNS no longer points at this node.";
const PROOF_GONE = "The verification TXT record is gone.";

const DnsStateRow = Schema.Literals(["pending", "synced", "conflict", "failed"]);

const HttpRow = Schema.Struct({
  id: Ids.DomainClaimId,
  unit_id: Ids.UnitId,
  port_id: Ids.PortId,
  hostname: Schema.String,
  kind: Schema.Literal("http"),
  verification_token: Schema.String,
  verified_at: Schema.NullOr(Schema.Int),
  acme_state: Schema.Literals(["waiting_for_dns", "active"]),
  dns_integration_id: Schema.NullOr(Ids.IntegrationId),
  origin_lock: Schema.Literals([0, 1]),
  route_revision: Schema.Int,
  dns_lost_at: Schema.NullOr(Schema.Int),
  dns_lost_detail: Schema.NullOr(Schema.String),
  dns_provision: Schema.Literals([0, 1]),
  dns_proxied: Schema.Literals([0, 1]),
  dns_state: Schema.NullOr(DnsStateRow),
  dns_detail: Schema.NullOr(Schema.String),
  created_at: Schema.Int,
  updated_at: Schema.Int,
});
type HttpRow = typeof HttpRow.Type;
const DirectRow = Schema.Struct({
  id: Ids.DomainClaimId,
  unit_id: Ids.UnitId,
  port_id: Ids.PortId,
  hostname: Schema.String,
  kind: Schema.Literal("direct"),
  dns_integration_id: Ids.IntegrationId,
  dns_state: DnsStateRow,
  dns_detail: Schema.NullOr(Schema.String),
  created_at: Schema.Int,
  updated_at: Schema.Int,
});
type DirectRow = typeof DirectRow.Type;
const DomainRow = Schema.Union([HttpRow, DirectRow]);
type DomainRow = typeof DomainRow.Type;
const ClaimIdRow = Schema.Struct({ id: Ids.DomainClaimId });
const OwnRow = Schema.Struct({ own: Schema.Literals([0, 1]) });
const HostnameRow = Schema.Struct({ hostname: Schema.String });
const OwnerRow = Schema.Struct({ organisation_id: Ids.OrgId });

/** Requires `id` to be some organisation's Cloudflare integration whose zone holds the panel's `hostname`. */
const requirePanelIntegration = Effect.fn("Domains.requirePanelIntegration")(function* (
  id: Ids.IntegrationId,
  hostname: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const owner = yield* sql`SELECT organisation_id FROM integration WHERE id = ${id}`.pipe(
    Rows.oneOption(OwnerRow),
  );
  if (owner._tag === "None") return yield* invalid(hostname, "No integration has this ID.");
  yield* requireDnsIntegration(owner.value.organisation_id, id, hostname);
});

const PanelOverlapRow = Schema.Struct({
  id: Ids.DomainClaimId,
  unit_id: Ids.UnitId,
  verified: Schema.Literals([0, 1]),
});
const OverlapRow = Schema.Struct({
  id: Ids.DomainClaimId,
  unit_id: Ids.UnitId,
  hostname: Schema.String,
});

const withoutWildcard = (hostname: string) => Str.replace(/^\*\./u, "")(hostname);

const verificationName = (hostname: string) => verificationOf(hostname, "").name;

const probeName = (hostname: string) =>
  Str.startsWith("*.")(hostname) ? `${WILDCARD_PROBE}.${withoutWildcard(hostname)}` : hostname;

const verificationOfRow = (row: HttpRow): Verification => ({
  ...verificationOf(row.hostname, row.verification_token),
  verifiedAt: row.verified_at === null ? null : DateTime.makeUnsafe(row.verified_at),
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

const httpDomainOf = (row: HttpRow, observed: Observed | undefined): HttpDomain => ({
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
  verification: verificationOfRow(row),
  certificate: certificateOf(row, observed),
  dnsWarning:
    row.dns_lost_at === null || row.dns_lost_detail === null
      ? null
      : { since: DateTime.makeUnsafe(row.dns_lost_at), detail: row.dns_lost_detail },
  createdAt: DateTime.makeUnsafe(row.created_at),
  updatedAt: DateTime.makeUnsafe(row.updated_at),
});

const directDomainOf = (row: DirectRow): DirectDomain => ({
  id: row.id,
  unitId: row.unit_id,
  portId: row.port_id,
  hostname: row.hostname,
  kind: "direct",
  dnsIntegrationId: row.dns_integration_id,
  dns: { state: row.dns_state, detail: row.dns_detail },
  createdAt: DateTime.makeUnsafe(row.created_at),
  updatedAt: DateTime.makeUnsafe(row.updated_at),
});

interface Where {
  readonly unit?: Ids.UnitId;
  readonly id?: Ids.DomainClaimId;
}

const rowsWhere = (where: Where & { readonly kind?: Domain["kind"] }) =>
  SqlClient.SqlClient.use(
    (sql) => sql`
      SELECT d.id, p.unit_id, d.port_id, d.hostname, d.kind, d.verification_token, d.verified_at,
        d.acme_state, d.dns_integration_id, d.origin_lock, d.route_revision,
        d.dns_lost_at, d.dns_lost_detail, d.dns_provision, d.dns_proxied, d.dns_state, d.dns_detail,
        d.created_at, d.updated_at
      FROM domain_claim d JOIN unit_port p ON p.id = d.port_id
      WHERE ${sql.and([
        ...(where.unit === undefined ? [] : [sql`p.unit_id = ${where.unit}`]),
        ...(where.id === undefined ? [] : [sql`d.id = ${where.id}`]),
        ...(where.kind === undefined ? [] : [sql`d.kind = ${where.kind}`]),
      ])}
      ORDER BY d.created_at, d.id
    `,
  );

const selectRows = (where: Where) => rowsWhere(where).pipe(Rows.all(DomainRow));

const selectHttpRows = (where: Where) =>
  rowsWhere({ ...where, kind: "http" }).pipe(Rows.all(HttpRow));

/** Returns the unit's earliest `http` hostname (`ALLOCO_DOMAIN`), or `null` if none. */
export const primaryDomain = (unit: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT d.hostname FROM domain_claim d JOIN unit_port p ON p.id = d.port_id
      WHERE p.unit_id = ${unit} AND d.kind = 'http' ORDER BY d.created_at, d.id LIMIT 1
    `.pipe(
      Rows.oneOption(HostnameRow),
      Effect.map(Option.match({ onNone: () => null, onSome: (row) => row.hostname })),
    ),
  );

const primaryChange = (before: string | null, after: string | null): PrimaryChange => ({
  before,
  after,
  changed: before !== after,
});

const domainChanged = (domain: Domain, now: number): Events.EventDraft =>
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

const invalid = (hostname: string, detail: string) =>
  Invalid.make({ code: "invalid_domain", detail: `${hostname}: ${detail}` });

const coversOne = (pattern: string, hostname: string) => {
  const suffix = `.${withoutWildcard(pattern)}`;
  if (!Str.endsWith(suffix)(hostname)) return false;
  const label = Str.slice(0, hostname.length - suffix.length)(hostname);
  return label !== "" && !Str.includes(".")(label);
};

const findPort = Effect.fn("Domains.findPort")(function* (unit: Ids.UnitId, port: Ids.PortId) {
  const ports = yield* selectPorts(unit);
  const found = Arr.findFirst(ports, (candidate) => candidate.id === port);
  if (found._tag === "None") return yield* NotFound.make({ resource: port });
  return found.value;
});

const requireDnsIntegration = (org: Ids.OrgId, id: Ids.IntegrationId, hostname: string) =>
  requireCloudflareZone(
    org,
    id,
    withoutWildcard(hostname),
    (detail) => invalid(hostname, detail),
    "DNS-01 needs a Cloudflare integration with a token.",
  );

const requireDirectIntegration = (org: Ids.OrgId, id: Ids.IntegrationId, hostname: string) =>
  requireCloudflareZone(
    org,
    id,
    hostname,
    (detail) => invalid(hostname, detail),
    "A TCP or UDP port's A/AAAA records are kept through a Cloudflare integration with a token.",
  );

/** Refuses settings only the gateway's HTTP serving has on a `direct` domain. */
const refuseHttpOnly = (hostname: string, input: DomainUpdate) => {
  if (input.originLock === true) {
    return Effect.fail(
      invalid(hostname, "Origin lock guards HTTP ports the gateway serves, not TCP or UDP ports."),
    );
  }
  if (input.proxied === true) {
    return Effect.fail(
      invalid(
        hostname,
        "Cloudflare's proxy carries HTTP only; a TCP or UDP port's records stay DNS-only.",
      ),
    );
  }
  if (input.provisionDns === false) {
    return Effect.fail(
      invalid(hostname, "A TCP or UDP port's domain is its DNS records; alloco always keeps them."),
    );
  }
  return Effect.void;
};

type Flags = Pick<HttpDomain, "dnsIntegrationId" | "originLock" | "provisionDns" | "proxied">;

const flagsAfter = (current: HttpDomain, input: DomainUpdate): Flags => ({
  dnsIntegrationId:
    input.dnsIntegrationId === undefined ? current.dnsIntegrationId : input.dnsIntegrationId,
  originLock: input.originLock ?? current.originLock,
  provisionDns: input.provisionDns ?? current.provisionDns,
  proxied: input.proxied ?? current.proxied,
});

const routingMoved = (current: Flags, next: Flags) =>
  current.dnsIntegrationId !== next.dnsIntegrationId || current.originLock !== next.originLock;

const provisioningMoved = (current: Flags, next: Flags) =>
  current.provisionDns !== next.provisionDns ||
  current.proxied !== next.proxied ||
  (next.provisionDns && current.dnsIntegrationId !== next.dnsIntegrationId);

const checkProvisioning = (hostname: string, flags: Omit<Flags, "originLock">) => {
  if (flags.provisionDns && flags.dnsIntegrationId === null) {
    return Effect.fail(
      invalid(hostname, "alloco provisions DNS records through a DNS integration. Attach one."),
    );
  }
  if (flags.proxied && !flags.provisionDns) {
    return Effect.fail(
      invalid(hostname, "Proxying applies to the records alloco provisions. Turn provisioning on."),
    );
  }
  return Effect.void;
};

/** Refuses a hostname a `direct` domain on this node already holds. */
const refuseDirect = Effect.fn("Domains.refuseDirect")(function* (hostname: string) {
  const sql = yield* SqlClient.SqlClient;
  const held = yield* Rows.count(
    sql`SELECT count(*) AS count FROM domain_claim WHERE hostname = ${hostname} AND kind = 'direct'`,
  );
  if (held > 0) {
    return yield* Conflict.make({
      code: "hostname_taken",
      detail: `${hostname} is already a domain for a TCP or UDP port on this node.`,
    });
  }
});

/** A `direct` domain holds its hostname alone: refuses one any domain on this node holds. */
const refuseAnyClaim = Effect.fn("Domains.refuseAnyClaim")(function* (
  hostname: string,
  project: Ids.ProjectId,
) {
  const sql = yield* SqlClient.SqlClient;
  const held = yield* sql`
    SELECT u.project_id = ${project} AS own FROM domain_claim d
    JOIN unit_port p ON p.id = d.port_id
    JOIN unit u ON u.id = p.unit_id
    WHERE d.hostname = ${hostname}
    ORDER BY own DESC LIMIT 1
  `.pipe(Rows.oneOption(OwnRow));
  if (held._tag === "None") return;
  return yield* Conflict.make({
    code: "hostname_taken",
    detail:
      held.value.own === 1
        ? `${hostname} is already claimed in this project.`
        : `${hostname} is already claimed on this node.`,
  });
});

const checkIntegrationChange = Effect.fn("Domains.checkIntegrationChange")(function* (
  org: Ids.OrgId,
  current: HttpDomain,
  integration: Ids.IntegrationId | null,
) {
  if (integration !== null) {
    return yield* requireDnsIntegration(org, integration, current.hostname);
  }
  if (Str.startsWith("*.")(current.hostname)) {
    return yield* invalid(current.hostname, "Wildcard domains require a DNS-01 integration.");
  }
});

const refuseReserved = Effect.fn("Domains.refuseReserved")(function* (
  hostname: string,
  wildcard: boolean,
  configured: ReadonlyArray<string>,
) {
  const { settings } = yield* GatewaySettings.read;
  const reserved =
    settings.panelHostname === null ? configured : [settings.panelHostname, ...configured];
  const covered = Arr.some(reserved, (panel) =>
    wildcard ? coversOne(hostname, panel) : hostname === panel,
  );
  if (covered) return yield* invalid(hostname, "This hostname is reserved for the alloco panel.");
});

/** Validates a panel hostname, rejecting verified overlaps and deleting unverified squatting claims. */
const panelHostnameOf = Effect.fn("Domains.panelHostnameOf")(function* (input: string) {
  const sql = yield* SqlClient.SqlClient;
  const checked = Hostnames.check(input);
  if ("problem" in checked) return yield* invalid(input, checked.problem);
  if (checked.wildcard) return yield* invalid(input, "The panel needs one exact hostname.");
  const { hostname } = checked;
  const parent = Str.slice(hostname.indexOf(".") + 1)(hostname);
  yield* refuseDirect(hostname);
  const claimed = yield* sql`
    SELECT d.id, p.unit_id, d.verified_at IS NOT NULL AS verified
    FROM domain_claim d JOIN unit_port p ON p.id = d.port_id
    WHERE d.kind = 'http' AND d.hostname IN (${hostname}, ${`*.${parent}`})
  `.pipe(Rows.all(PanelOverlapRow));
  if (Arr.some(claimed, (row) => row.verified === 1)) {
    return yield* Conflict.make({
      code: "hostname_taken",
      detail: `A domain claim already serves ${hostname}.`,
    });
  }
  if (claimed.length > 0) {
    yield* sql`DELETE FROM domain_claim WHERE ${sql.in(
      "id",
      Arr.map(claimed, (row) => row.id),
    )}`;
  }
  return { hostname, dropped: claimed };
});

const ancestry = (name: string) => {
  const labels = Str.split(name, ".");
  return Arr.map(Arr.range(0, labels.length - 1), (index) =>
    Arr.join(Arr.drop(labels, index), "."),
  );
};

/**
 * Finds other projects' claims colliding with `hostname` (same name or overlapping wildcard zone):
 * with `held`, verified `http` claims and `direct` domains (their integration's zone token is their
 * proof); without, unverified `http` claims. Within a single project, exact claims under its own
 * wildcard are allowed.
 */
const overlapping = (hostname: string, project: Ids.ProjectId, held: boolean) =>
  SqlClient.SqlClient.use((sql) => {
    const wildcard = Str.startsWith("*.")(hostname);
    const name = withoutWildcard(hostname);
    const coveringWildcards = Arr.map(ancestry(name), (zone) => `*.${zone}`);
    return sql`
      SELECT d.id, p.unit_id, d.hostname FROM domain_claim d
      JOIN unit_port p ON p.id = d.port_id
      JOIN unit u ON u.id = p.unit_id
      WHERE u.project_id != ${project}
        AND ${
          held
            ? sql`(d.verified_at IS NOT NULL OR d.kind = 'direct')`
            : sql`(d.verified_at IS NULL AND d.kind = 'http')`
        }
        AND (${sql.or([
          sql`d.hostname = ${hostname}`,
          sql.in("d.hostname", coveringWildcards),
          ...(wildcard ? [sql`d.hostname = ${name}`, sql`d.hostname GLOB ${`*.${name}`}`] : []),
        ])})
      ORDER BY d.hostname, d.id
    `.pipe(Rows.all(OverlapRow));
  });

/** Finds fenced hostnames colliding with `hostname` that Caddy has not yet confirmed removed. */
const fencedOverlap = (hostname: string) =>
  SqlClient.SqlClient.use((sql) => {
    const wildcard = Str.startsWith("*.")(hostname);
    const name = withoutWildcard(hostname);
    const coveringWildcards = Arr.map(ancestry(name), (zone) => `*.${zone}`);
    return sql`
      SELECT value AS hostname FROM gateway_fence
      WHERE kind = 'hostname' AND (${sql.or([
        sql`value = ${hostname}`,
        sql.in("value", coveringWildcards),
        ...(wildcard ? [sql`value = ${name}`, sql`value GLOB ${`*.${name}`}`] : []),
      ])})
    `.pipe(Rows.all(HostnameRow));
  });

/** Refuses overlaps with what other projects hold: verified claims and `direct` domains. */
const refuseOverlap = Effect.fn("Domains.refuseOverlap")(function* (
  hostname: string,
  project: Ids.ProjectId,
) {
  const [found] = yield* overlapping(hostname, project, true);
  if (found !== undefined) {
    return yield* Conflict.make({
      code: "hostname_taken",
      detail:
        found.hostname === hostname
          ? `${hostname} is already claimed on this node.`
          : `${hostname} overlaps ${found.hostname} in another project. Choose a different domain.`,
    });
  }
});

/** Rejects duplicate claims within `project` or overlaps with what other projects hold. */
const refuseTaken = Effect.fn("Domains.refuseTaken")(function* (
  hostname: string,
  project: Ids.ProjectId,
) {
  const sql = yield* SqlClient.SqlClient;
  const own = yield* sql`
    SELECT d.id FROM domain_claim d
    JOIN unit_port p ON p.id = d.port_id
    JOIN unit u ON u.id = p.unit_id
    WHERE u.project_id = ${project} AND d.hostname = ${hostname}
  `.pipe(Rows.ids);
  if (own.length > 0) {
    return yield* Conflict.make({
      code: "hostname_taken",
      detail: `${hostname} is already claimed in this project.`,
    });
  }
  yield* refuseOverlap(hostname, project);
});

export interface Options {
  /** Additional panel hostnames from `ALLOCO_ORIGINS` reserved alongside `settings.panelHostname`. */
  readonly panelHostnames?: ReadonlyArray<string>;
}

/** The valid, exact hostnames among `ALLOCO_ORIGINS`' panel hostnames. */
const reservedOf = (hostnames: ReadonlyArray<string>) =>
  Arr.flatMap(hostnames, (input) => {
    const checked = Hostnames.check(input);
    return "problem" in checked || checked.wildcard ? [] : [checked.hostname];
  });

const make = Effect.fn("Domains.make")(function* (options: Options) {
  const configured = reservedOf(options.panelHostnames ?? []);
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const dns = yield* DnsCheck;
  const dnsRecords = yield* DnsRecords;
  const routeSignal = yield* RouteSignal;
  const certificates = yield* GatewayCertificates;
  const due = yield* Queue.unbounded<Ids.DomainClaimId>();
  const checkSoon = (id: Ids.DomainClaimId) => Effect.asVoid(Queue.offer(due, id));

  const toHttp = (row: HttpRow) =>
    Effect.map(certificates.of(row.hostname), (observed) => httpDomainOf(row, observed));
  const toDomain = (row: DomainRow): Effect.Effect<Domain> =>
    row.kind === "direct" ? Effect.succeed(directDomainOf(row)) : toHttp(row);
  const selectDomains = (where: Where) =>
    Effect.flatMap(selectRows(where), (rows) => Effect.forEach(rows, toDomain, { concurrency: 1 }));
  const fetchDomain = (unit: Ids.UnitId, id: Ids.DomainClaimId) =>
    selectRows({ unit, id }).pipe(
      Effect.flatMap(Rows.firstOr(() => NotFound.make({ resource: id }))),
      Effect.flatMap(toDomain),
    );
  const fetchHttp = (where: Where & { readonly id: Ids.DomainClaimId }) =>
    selectHttpRows(where).pipe(
      Effect.flatMap(Rows.firstOr(() => NotFound.make({ resource: where.id }))),
      Effect.flatMap(toHttp),
    );

  const list: Shape["list"] = (principal, unit) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        yield* viewer.require("network.read", { scope: Access.unitScope(unit) });
        yield* fetchUnit(unit);
        return yield* selectDomains({ unit });
      }),
    );

  const checkHttpClaim = Effect.fn("Domains.checkHttpClaim")(function* (
    located: { readonly organisationId: Ids.OrgId; readonly projectId: Ids.ProjectId },
    input: DomainClaim,
  ) {
    const checked = Hostnames.check(input.hostname);
    if ("problem" in checked) return yield* invalid(input.hostname, checked.problem);
    const { hostname, wildcard } = checked;
    // Verify derived DNS lookup names (`_alloco-verify.` / wildcard probe) also stay within RFC 1035's 253-char limit.
    if (
      Arr.some(
        [verificationName(hostname), probeName(hostname)],
        (name) => name.length > Hostnames.MAX_LENGTH,
      )
    ) {
      return yield* invalid(
        hostname,
        `The hostname is too long to verify: its DNS records' names would exceed ${Hostnames.MAX_LENGTH} characters.`,
      );
    }
    const integration = input.dnsIntegrationId ?? null;
    if (wildcard && integration === null) {
      return yield* invalid(
        hostname,
        "Wildcard domains require DNS-01 verification. Attach a DNS integration.",
      );
    }
    if (integration !== null) {
      yield* requireDnsIntegration(located.organisationId, integration, hostname);
    }
    yield* checkProvisioning(hostname, {
      dnsIntegrationId: integration,
      provisionDns: input.provisionDns === true,
      proxied: input.proxied === true,
    });
    yield* refuseReserved(hostname, wildcard, configured);
    yield* refuseTaken(hostname, located.projectId);
    yield* refuseDirect(hostname);
    return { hostname, integration };
  });

  const checkDirectClaim = Effect.fn("Domains.checkDirectClaim")(function* (
    located: { readonly organisationId: Ids.OrgId; readonly projectId: Ids.ProjectId },
    port: Catalog.UnitPort,
    input: DomainClaim,
  ) {
    const checked = Hostnames.check(input.hostname);
    if ("problem" in checked) return yield* invalid(input.hostname, checked.problem);
    const { hostname } = checked;
    if (checked.wildcard) {
      return yield* invalid(hostname, "A TCP or UDP port's domain is one exact hostname.");
    }
    yield* refuseHttpOnly(hostname, input);
    if (port.hostPort === null) {
      return yield* invalid(hostname, "Publish the port on a host port first.");
    }
    const integration = input.dnsIntegrationId ?? null;
    if (integration === null) {
      return yield* invalid(
        hostname,
        "alloco keeps a TCP or UDP port's A/AAAA records through a Cloudflare integration. Attach one.",
      );
    }
    yield* requireDirectIntegration(located.organisationId, integration, hostname);
    yield* refuseReserved(hostname, false, configured);
    yield* refuseAnyClaim(hostname, located.projectId);
    yield* refuseOverlap(hostname, located.projectId);
    return { hostname, integration };
  });

  const claim: Shape["claim"] = (principal, unit, input, options) =>
    authorizer.run(
      principal,
      "network.write",
      { scope: Access.unitScope(unit) },
      input,
      Effect.fn("Domains.claim")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const target = yield* unitIn(proof.targets.scope);
        const located = yield* fetchUnit(target);
        const place = { organisationId: located.organisationId, projectId: located.unit.projectId };
        const port = yield* findPort(target, input.portId);
        const before = yield* primaryDomain(target);
        const id = yield* Ids.make("dom");
        const now = yield* Clock.currentTimeMillis;
        if (port.http) {
          if (port.protocol !== "tcp") {
            return yield* invalid(input.hostname, "Domains route to a TCP port marked as HTTP.");
          }
          const { hostname, integration } = yield* checkHttpClaim(place, input);
          const provision = input.provisionDns === true;
          yield* sql`
            INSERT INTO domain_claim
              (id, port_id, kind, hostname, verification_token, acme_state, dns_integration_id,
                origin_lock, dns_provision, dns_proxied, dns_state, created_at, updated_at)
            VALUES (${id}, ${input.portId}, 'http', ${hostname}, ${Crypto.randomHex(16)},
              'waiting_for_dns', ${integration}, ${input.originLock === true ? 1 : 0},
              ${provision ? 1 : 0}, ${input.proxied === true ? 1 : 0},
              ${provision ? "pending" : null}, ${now}, ${now})
          `;
        } else {
          const { hostname, integration } = yield* checkDirectClaim(place, port, input);
          yield* sql`
            INSERT INTO domain_claim
              (id, port_id, kind, hostname, dns_integration_id, dns_provision, dns_state,
                created_at, updated_at)
            VALUES (${id}, ${input.portId}, 'direct', ${hostname}, ${integration}, 1, 'pending',
              ${now}, ${now})
          `;
        }
        const domain = yield* fetchDomain(target, id);
        const after = yield* primaryDomain(target);
        const primary = primaryChange(before, after);
        return {
          result: { domain, primary },
          events: [domainChanged(domain, now)],
          hotUpdates: [routeSignal.wake, checkSoon(id), dnsRecords.wake],
        };
      }),
      options,
    );

  const update: Shape["update"] = (principal, unit, id, input, options) =>
    authorizer.run(
      principal,
      "network.write",
      { scope: Access.unitScope(unit) },
      { id, ...input },
      Effect.fn("Domains.update")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const target = yield* unitIn(proof.targets.scope);
        const located = yield* fetchUnit(target);
        const current = yield* fetchDomain(target, id);
        if (current.kind === "direct") {
          return yield* updateDirect(located.organisationId, current, input);
        }
        const next = flagsAfter(current, input);
        if (next.dnsIntegrationId !== current.dnsIntegrationId) {
          yield* checkIntegrationChange(located.organisationId, current, next.dnsIntegrationId);
        }
        yield* checkProvisioning(current.hostname, next);
        const now = yield* Clock.currentTimeMillis;
        const provisioning = provisioningMoved(current, next);
        const routing = routingMoved(current, next);
        if (provisioning || routing) {
          yield* sql`
            UPDATE domain_claim
            SET dns_integration_id = ${next.dnsIntegrationId},
              origin_lock = ${next.originLock ? 1 : 0},
              route_revision = route_revision + ${routing ? 1 : 0},
              dns_provision = ${next.provisionDns ? 1 : 0}, dns_proxied = ${next.proxied ? 1 : 0},
              dns_state = ${provisioning ? (next.provisionDns ? "pending" : null) : sql`dns_state`},
              dns_detail = ${provisioning ? null : sql`dns_detail`},
              updated_at = ${now}
            WHERE id = ${id}
          `;
        }
        const domain = yield* fetchDomain(target, id);
        return {
          result: domain,
          events: [domainChanged(domain, now)],
          hotUpdates: [routeSignal.wake, dnsRecords.wake],
        };
      }),
      options,
    );

  const release: Shape["release"] = (principal, unit, id, options) =>
    authorizer.run(
      principal,
      "network.write",
      { scope: Access.unitScope(unit) },
      { id },
      Effect.fn("Domains.release")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const target = yield* unitIn(proof.targets.scope);
        yield* fetchUnit(target);
        yield* fetchDomain(target, id);
        const before = yield* primaryDomain(target);
        yield* sql`DELETE FROM domain_claim WHERE id = ${id}`;
        const now = yield* Clock.currentTimeMillis;
        const after = yield* primaryDomain(target);
        return {
          result: primaryChange(before, after),
          events: [resourceDeleted({ scope: Access.unitScope(target), resourceId: id, now })],
          hotUpdates: [routeSignal.wake, dnsRecords.wake],
        };
      }),
      options,
    );

  /** A `direct` domain takes only another Cloudflare integration whose zone holds its hostname. */
  const updateDirect = Effect.fn("Domains.updateDirect")(function* (
    org: Ids.OrgId,
    current: DirectDomain,
    input: DomainUpdate,
  ) {
    const sql = yield* SqlClient.SqlClient;
    yield* refuseHttpOnly(current.hostname, input);
    if (input.dnsIntegrationId === null) {
      return yield* invalid(
        current.hostname,
        "A TCP or UDP port's domain keeps a Cloudflare integration. Release the domain instead.",
      );
    }
    const now = yield* Clock.currentTimeMillis;
    const integration = input.dnsIntegrationId;
    if (integration !== undefined && integration !== current.dnsIntegrationId) {
      yield* requireDirectIntegration(org, integration, current.hostname);
      yield* sql`
        UPDATE domain_claim
        SET dns_integration_id = ${integration}, dns_state = 'pending', dns_detail = NULL,
          updated_at = ${now}
        WHERE id = ${current.id}
      `;
    }
    const domain = yield* fetchDomain(current.unitId, current.id);
    return {
      result: domain,
      events: [domainChanged(domain, now)],
      hotUpdates: [dnsRecords.wake],
    };
  });

  const retry: Shape["retry"] = (principal, unit, id, options) =>
    authorizer.run(
      principal,
      "network.write",
      { scope: Access.unitScope(unit) },
      { id, retry: true },
      Effect.fn("Domains.retry")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const target = yield* unitIn(proof.targets.scope);
        const current = yield* fetchDomain(target, id);
        if (current.kind === "http") {
          return { result: current, hotUpdates: [checkSoon(id), dnsRecords.retry] };
        }
        if (current.dns.state !== "conflict" && current.dns.state !== "failed") {
          return { result: current, hotUpdates: [dnsRecords.retry] };
        }
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          UPDATE domain_claim SET dns_state = 'pending', dns_detail = NULL, updated_at = ${now}
          WHERE id = ${id}
        `;
        const domain = yield* fetchDomain(target, id);
        return {
          result: domain,
          events: [domainChanged(domain, now)],
          hotUpdates: [dnsRecords.retry],
        };
      }),
      options,
    );

  const activate = Effect.fn("Domains.activate")(function* (
    domain: HttpDomain,
    cloudflare: ReadonlyArray<string>,
  ) {
    const { id } = domain;
    if (!(yield* dns.pointsAtNode(probeName(domain.hostname), cloudflare))) {
      return domain.acmeState;
    }
    const { verification } = domain;
    if (!(yield* dns.hasTxt(verification.name, verification.value))) return domain.acmeState;
    return yield* authorizer.runSystem(
      "domain DNS points at the node",
      "network.write",
      { scope: Access.unitScope(domain.unitId) },
      Effect.fn("Domains.activateCommit")(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = yield* Clock.currentTimeMillis;
        const { unit } = yield* fetchUnit(domain.unitId);
        // Re-check inside the write transaction in case another project verified an overlapping claim or holds a direct domain under it.
        const held = yield* overlapping(domain.hostname, unit.projectId, true);
        if (held.length > 0) return { result: domain.acmeState };
        // Defer activation until Caddy confirms the old route's fence is cleared.
        if ((yield* fencedOverlap(domain.hostname)).length > 0) return { result: domain.acmeState };
        const moved = yield* sql`
          UPDATE domain_claim
          SET acme_state = 'active', verified_at = ${now},
            route_revision = route_revision + 1, updated_at = ${now}
          WHERE id = ${id} AND hostname = ${domain.hostname} AND acme_state = 'waiting_for_dns'
          RETURNING id
        `.pipe(Rows.ids);
        if (moved.length === 0) return { result: domain.acmeState };
        const superseded = yield* overlapping(domain.hostname, unit.projectId, false);
        if (superseded.length > 0) {
          yield* sql`DELETE FROM domain_claim WHERE ${sql.in(
            "id",
            Arr.map(superseded, (row) => row.id),
          )}`;
        }
        const active = yield* fetchHttp({ unit: domain.unitId, id });
        return {
          result: active.acmeState,
          events: [
            domainChanged(active, now),
            ...Arr.map(superseded, (row) =>
              resourceDeleted({ scope: Access.unitScope(row.unit_id), resourceId: row.id, now }),
            ),
          ],
          hotUpdates: [routeSignal.wake],
        };
      }),
    );
  });

  /** Re-checks an active claim and records `dnsWarning` on transitions without removing its route. */
  const recheck = Effect.fn("Domains.recheck")(function* (
    domain: HttpDomain,
    cloudflare: ReadonlyArray<string>,
  ) {
    const { verification } = domain;
    const pointing = yield* dns.pointsAtNode(probeName(domain.hostname), cloudflare);
    const proven = yield* dns.hasTxt(verification.name, verification.value);
    const detail = !pointing ? DNS_MOVED : !proven ? PROOF_GONE : null;
    if (detail === (domain.dnsWarning?.detail ?? null)) return;
    yield* authorizer.runSystem(
      detail === null ? "domain DNS points at the node again" : "domain DNS moved away",
      "network.write",
      { scope: Access.unitScope(domain.unitId) },
      Effect.fn("Domains.recordDns")(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = yield* Clock.currentTimeMillis;
        const moved = yield* sql`
          UPDATE domain_claim
          SET dns_lost_at = ${detail === null ? null : sql`COALESCE(dns_lost_at, ${now})`},
            dns_lost_detail = ${detail}, updated_at = ${now}
          WHERE id = ${domain.id} AND acme_state = 'active'
          RETURNING id
        `.pipe(Rows.ids);
        if (moved.length === 0) return { result: undefined };
        const changed = yield* fetchHttp({ unit: domain.unitId, id: domain.id });
        return { result: undefined, events: [domainChanged(changed, now)] };
      }),
    );
  });

  const checkDns: Shape["checkDns"] = Effect.fn("Domains.checkDns")(function* (id) {
    const { domain, cloudflare } = yield* readDb.read(
      Effect.all(
        {
          domain: fetchHttp({ id }),
          cloudflare: Effect.map(
            GatewaySettings.read,
            ({ settings }) => settings.cloudflare?.ranges ?? [],
          ),
        },
        { concurrency: 1 },
      ),
    );
    if (domain.acmeState === "waiting_for_dns") return yield* activate(domain, cloudflare);
    yield* recheck(domain, cloudflare);
    return domain.acmeState;
  });

  const checkAllIn = Effect.fn("Domains.checkAllIn")(function* (state: AcmeState) {
    const ids = yield* readDb.read(
      SqlClient.SqlClient.use((sql) =>
        sql`
          SELECT id FROM domain_claim WHERE kind = 'http' AND acme_state = ${state} ORDER BY id
        `.pipe(Rows.all(ClaimIdRow)),
      ),
    );
    return yield* Effect.forEach(
      ids,
      ({ id }) =>
        checkDns(id).pipe(
          Effect.catchTags({
            NotFound: () => Effect.succeed("gone" as const),
            DnsLookupFailed: () => Effect.succeed(state),
          }),
        ),
      { concurrency: 4 },
    );
  });

  const checkServed: Shape["checkServed"] = Effect.gen(function* () {
    yield* checkAllIn("active");
    const warned = yield* readDb.read(
      SqlClient.SqlClient.use((sql) =>
        sql`
          SELECT id FROM domain_claim WHERE kind = 'http' AND dns_lost_at IS NOT NULL
        `.pipe(Rows.ids),
      ),
    );
    return warned.length;
  });

  const checkWaiting: Shape["checkWaiting"] = Effect.map(
    checkAllIn("waiting_for_dns"),
    (states) => Arr.filter(states, (state) => state === "active").length,
  );

  yield* checkServed.pipe(
    Effect.catchCause((cause) => Effect.logWarning("active domain DNS check failed", cause)),
    Effect.delay(SERVED_CHECK_EVERY),
    Effect.forever,
    Effect.forkScoped,
  );

  yield* Queue.take(due).pipe(
    Effect.flatMap((id) => Effect.ignore(checkDns(id))),
    Effect.forever,
    Effect.forkScoped,
  );

  const stored = yield* Effect.orDie(readDb.read(GatewaySettings.read));
  const panel = yield* Ref.make(stored.settings.panelHostname);

  const setPanelHostname: Shape["setPanelHostname"] = (principal, input, runOptions) =>
    authorizer.run(
      principal,
      "node.settings.update",
      {},
      {
        panelHostname: input.hostname,
        dnsIntegrationId: input.dnsIntegrationId,
        originLock: input.originLock,
      },
      Effect.fn("Domains.setPanelHostname")(function* () {
        const reserved = input.hostname === null ? null : yield* panelHostnameOf(input.hostname);
        const hostname = reserved?.hostname ?? null;
        const { settings } = yield* GatewaySettings.read;
        const asked =
          input.dnsIntegrationId === undefined
            ? settings.panelDnsIntegrationId
            : input.dnsIntegrationId;
        const integration = hostname === null ? null : asked;
        if (hostname !== null && integration !== null) {
          yield* requirePanelIntegration(integration, hostname);
        }
        const now = yield* Clock.currentTimeMillis;
        const revision = yield* GatewaySettings.write(
          {
            ...settings,
            panelHostname: hostname,
            panelDnsIntegrationId: integration,
            panelOriginLock: hostname !== null && (input.originLock ?? settings.panelOriginLock),
          },
          now,
        );
        return {
          result: revision,
          events: Arr.map(reserved?.dropped ?? [], (row) =>
            resourceDeleted({ scope: Access.unitScope(row.unit_id), resourceId: row.id, now }),
          ),
          hotUpdates: [Ref.set(panel, hostname), routeSignal.wake],
        };
      }),
      runOptions,
    );

  return Domains.of({
    list,
    claim,
    update,
    release,
    retry,
    checkDns,
    checkWaiting,
    checkServed,
    setPanelHostname,
    panelHostname: Ref.get(panel),
  });
});

export const layer = (options: Options = {}) => Layer.effect(Domains, make(options));
