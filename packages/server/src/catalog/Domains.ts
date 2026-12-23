import { Access, type Catalog, type Events, Gateway, Ids } from "@alloco/contract";
import { DnsWarnings } from "@alloco/contract/pure";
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

import { SESSION_TTL_MS } from "#access/Authenticator.ts";
import { Authorizer, type ReadFailure, type RunFailure, type Seen } from "#access/Authorizer.ts";
import type { Forbidden } from "#access/Errors.ts";
import type * as Policy from "#access/Policy.ts";
import { type Principal, actorKey } from "#access/PrincipalLoader.ts";
import * as Crypto from "#crypto/Crypto.ts";
import { resourceChanged, resourceDeleted } from "#events/Drafts.ts";
import * as Background from "#fibers/Background.ts";
import * as Loops from "#fibers/Loops.ts";
import { GatewayCertificates, type Observed } from "#gateway/Certificates.ts";
import { CloudflareDns } from "#gateway/CloudflareDns.ts";
import { RouteSignal } from "#gateway/RouteSignal.ts";
import * as GatewaySettings from "#gateway/Settings.ts";
import type { CommitFailure } from "#store/Commit.ts";
import { type StoreFailure, NotFound, Conflict, Invalid } from "#store/Errors.ts";
import { KeyRing } from "#store/KeyRing.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";

import { primaryDomain, primaryOrder } from "./Builtins.ts";
import { type AddressAnswer, DnsCheck, type Session, type TxtAnswer } from "./DnsCheck.ts";
import { DnsRecords, verificationOf } from "./DnsRecords.ts";
import * as Diagnostics from "./DomainDiagnostics.ts";
import * as DomainDirect from "./DomainDirect.ts";
import * as DomainProof from "./DomainProof.ts";
import * as DomainRoutes from "./DomainRoutes.ts";
import * as DomainSettings from "./DomainSettings.ts";
import * as Hostnames from "./Hostnames.ts";
import { fetchIntegration } from "./Integrations.ts";
import { NodeIdentity } from "./NodeIdentity.ts";
import { fetchUnit, selectPorts, unitIn } from "./UnitRows.ts";
import { callerReaches } from "./Units.ts";
import * as Zones from "./Zones.ts";

/** Tracks changes to a unit's primary domain (`ALLOCO_DOMAIN` / `ALLOCO_URL`), which require a restart. */
interface PrimaryChange {
  readonly before: string | null;
  readonly after: string | null;
  readonly changed: boolean;
}

type ClaimFailure = Conflict | NotFound | Invalid;

/** Whether the caller sees a place, as `callerReaches` decides. */
type Sees = ReturnType<typeof callerReaches>;

interface Shape {
  readonly list: (
    principal: Principal,
    unit: Ids.UnitId,
  ) => Effect.Effect<
    Seen<ReadonlyArray<Gateway.Domain>> & { readonly routedPortIds: ReadonlyArray<Ids.PortId> },
    ReadFailure<Forbidden | NotFound>
  >;
  /**
   * Claims a hostname on an HTTP port in `waiting_for_dns` state and queues an immediate DNS
   * verification check; a hostname the organisation's approved domains cover is verified and
   * served at once, unless another organisation's proof or another project's claim stands in its
   * way, or Cloudflare has yet to say whether it does. On any other port, claims a `direct` domain, asks Cloudflare at once
   * whether its integration's zone is active, and returns the domain as that left it: holding its
   * hostname with a DNS record pass queued, or waiting, its `dns` saying what for.
   */
  readonly claim: (
    principal: Principal,
    unit: Ids.UnitId,
    input: Gateway.DomainClaim,
  ) => Effect.Effect<
    { readonly domain: Gateway.Domain; readonly primary: PrimaryChange },
    RunFailure<ClaimFailure>
  >;
  readonly update: (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
    input: Gateway.DomainUpdate,
  ) => Effect.Effect<Gateway.Domain, RunFailure<ClaimFailure>>;
  readonly release: (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
  ) => Effect.Effect<PrimaryChange, RunFailure<NotFound>>;
  /**
   * Checks an `http` domain's DNS now, within bounded time, and returns it as the check left it:
   * its `lastCheck` says what was asked and found. Also queues a pass over provisioned records. A
   * `direct` domain that waits has Cloudflare asked about its zone now; one that holds its
   * hostname goes back to `pending` when its records are in `conflict` or `failed`.
   */
  readonly retry: (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
  ) => Effect.Effect<Gateway.Domain, RunFailure<NotFound>>;
  /**
   * Checks DNS and ownership for `id` and records what it found as `lastCheck`. Activates waiting
   * claims (deleting competing unverified claims); updates `dnsWarning` on active claims without
   * removing their route. A lookup that fails is part of what it found, never a failure of the check.
   */
  readonly checkDns: (
    id: Ids.DomainClaimId,
  ) => Effect.Effect<Gateway.AcmeState, NotFound | StoreFailure | CommitFailure>;
  /**
   * Checks all `waiting_for_dns` claims, and every `direct` claim waiting for its zone, and returns
   * how many `http` claims transitioned to `active`.
   */
  readonly checkWaiting: Effect.Effect<number, StoreFailure | CommitFailure>;
  /** Checks all `active` claims and returns how many carry a `dnsWarning`. */
  readonly checkServed: Effect.Effect<number, StoreFailure | CommitFailure>;
  /**
   * Needs `node: full`. Reserves the panel hostname, with the DNS integration and origin lock asked
   * (omitted ones are kept, all cleared with the hostname); fails with `Conflict` if a claim that
   * holds its hostname overlaps it.
   */
  readonly setPanelHostname: (
    principal: Principal,
    input: Gateway.PanelHostname,
  ) => Effect.Effect<number, RunFailure<Conflict | Invalid | NotFound>>;
  readonly panelHostname: Effect.Effect<string | null>;
  /**
   * Needs `node: full`. Verifies one waiting `http` claim without proof and serves it at once,
   * whatever its DNS says, recording who did. Fails with `Conflict` when another project holds an
   * overlapping name or another organisation has proven the hostname's zone.
   */
  readonly verify: (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
  ) => Effect.Effect<Gateway.Domain, RunFailure<ClaimFailure>>;
  readonly orgVerification: (
    principal: Principal,
    org: Ids.OrgId,
  ) => Effect.Effect<Seen<Gateway.OrgDomainVerification>, ReadFailure<Forbidden | NotFound>>;
  /**
   * Needs `node: full`. Replaces the organisation's approved domains, recording who did. Claims
   * already verified stay so whatever was removed.
   */
  readonly setOrgVerification: (
    principal: Principal,
    org: Ids.OrgId,
    input: Gateway.OrgDomainVerificationUpdate,
  ) => Effect.Effect<Gateway.OrgDomainVerification, RunFailure<Conflict | Invalid | NotFound>>;
  /**
   * Needs `node: full`. Forgets a zone the organisation proved; claims already verified through
   * it stay.
   */
  readonly revokeZone: (
    principal: Principal,
    org: Ids.OrgId,
    zone: string,
  ) => Effect.Effect<void, RunFailure<NotFound>>;
  readonly settings: (
    principal: Principal,
  ) => Effect.Effect<Seen<Gateway.DomainSettings>, ReadFailure<Forbidden | NotFound>>;
  /** Needs `node: full`. */
  readonly updateSettings: (
    principal: Principal,
    input: Gateway.DomainSettingsUpdate,
  ) => Effect.Effect<Gateway.DomainSettings, RunFailure<Conflict | Invalid>>;
}

export class Domains extends Context.Service<Domains, Shape>()("alloco/catalog/Domains") {}

/** Stand-in subdomain used to probe A/AAAA records for wildcard claims. */
const WILDCARD_PROBE = "alloco-dns-check";
const SERVED_CHECK_EVERY = Duration.minutes(15);
/** Bounds one domain check, so `retry` answers in time whatever DNS and Cloudflare do. */
const CHECK_TIMEOUT = Duration.seconds(20);
/** Bounds one lookup of a check: a slow one fails alone, and what the others found stands. */
const LOOKUP_TIMEOUT = Duration.seconds(8);
/** Bounds a lookup whose answer the check can conclude without. */
const OPTIONAL_TIMEOUT = Duration.seconds(3);
const CLOUDFLARE_TIMEOUT = Duration.seconds(6);

/**
 * Runs `lookup` for at most `share`, and gives what `late` makes of the reason when it has not
 * answered by then.
 */
type Within = <A>(
  lookup: Effect.Effect<A>,
  share: Duration.Duration,
  late: (reason: string) => A,
) => Effect.Effect<A>;

/** One check's time: every lookup takes its own share of what is left of `CHECK_TIMEOUT`. */
const budget = Effect.map(Clock.currentTimeMillis, (began): Within => {
  const deadline = began + Duration.toMillis(CHECK_TIMEOUT);
  return (lookup, share, late) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => {
      if (now >= deadline) {
        return Effect.succeed(
          late(`the check's ${Duration.format(CHECK_TIMEOUT)} ran out before this was asked`),
        );
      }
      const most = Duration.min(share, Duration.millis(deadline - now));
      return Effect.map(
        Effect.timeoutOption(lookup, most),
        Option.getOrElse(() => late(`no answer in ${Duration.format(most)}`)),
      );
    });
});

const LastCheckJson = Schema.fromJsonString(Gateway.DomainLastCheck);
const encodeLastCheck = Schema.encodeEffect(LastCheckJson);
const EPOCH = DateTime.makeUnsafe(0);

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
type HttpRow = typeof HttpRow.Type;
const DirectRow = Schema.Struct({
  ...domainColumns,
  kind: Schema.Literal("direct"),
  dns_integration_id: Ids.IntegrationId,
  dns_state: Gateway.DnsState,
});
type DirectRow = typeof DirectRow.Type;
const DomainRow = Schema.Union([HttpRow, DirectRow]);
type DomainRow = typeof DomainRow.Type;
const ClaimIdRow = Schema.Struct({ id: Ids.DomainClaimId });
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
  held: Schema.Literals([0, 1]),
});
const OverlapRow = Schema.Struct({
  id: Ids.DomainClaimId,
  unit_id: Ids.UnitId,
  project_id: Ids.ProjectId,
  kind: Schema.Literals(["http", "direct"]),
  hostname: Schema.String,
  created_at: Schema.Int,
});

const verificationName = (hostname: string) => verificationOf(hostname, "").name;

const probeName = (hostname: string) =>
  Str.startsWith("*.")(hostname)
    ? `${WILDCARD_PROBE}.${Hostnames.withoutWildcard(hostname)}`
    : hostname;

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

const httpDomainOf = (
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

const directDomainOf = (row: DirectRow): Gateway.DirectDomain => ({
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

interface Where {
  readonly unit?: Ids.UnitId;
  readonly id?: Ids.DomainClaimId;
}

const rowsWhere = (where: Where & { readonly kind?: Gateway.Domain["kind"] }) =>
  SqlClient.SqlClient.use(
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

const selectRows = (where: Where) => rowsWhere(where).pipe(Rows.all(DomainRow));

const selectHttpRows = (where: Where) =>
  rowsWhere({ ...where, kind: "http" }).pipe(Rows.all(HttpRow));

const primaryChange = (before: string | null, after: string | null): PrimaryChange => ({
  before,
  after,
  changed: before !== after,
});

// Template inputs affect the restart indicator returned by unit reads.
const primaryEvents = (unit: Ids.UnitId, changed: boolean, now: number) =>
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

/** Losing a waiting claim can change the unit's primary domain. */
const waitingClaimsGone = (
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

const domainChanged = (domain: Gateway.Domain, now: number): Events.EventDraft =>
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
  const suffix = `.${Hostnames.withoutWildcard(pattern)}`;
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

const requireDnsIntegration = Effect.fn("Domains.requireDnsIntegration")(function* (
  org: Ids.OrgId,
  id: Ids.IntegrationId,
  hostname: string,
  kind: Gateway.Domain["kind"] = "http",
) {
  const integration = yield* fetchIntegration(org, id);
  if (integration.kind !== "cloudflare" || !integration.hasCredential) {
    return yield* invalid(
      hostname,
      kind === "http"
        ? "DNS-01 needs a Cloudflare integration with a token."
        : "A TCP or UDP port's A/AAAA records are kept through a Cloudflare integration with a token.",
    );
  }
  if (!Zones.covers(integration.address, hostname)) {
    return yield* invalid(hostname, `The integration only edits the ${integration.address} zone.`);
  }
});

/** Refuses settings only the gateway's HTTP serving has on a `direct` domain. */
const refuseHttpOnly = (hostname: string, input: Gateway.DomainUpdate) => {
  if (DomainRoutes.asksRouting(input)) {
    return Effect.fail(
      invalid(
        hostname,
        "Redirects and path routes are the gateway's, which serves HTTP ports, not TCP or UDP ports.",
      ),
    );
  }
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

type Flags = Pick<
  Gateway.HttpDomain,
  "dnsIntegrationId" | "originLock" | "provisionDns" | "proxied"
>;

const flagsAfter = (current: Gateway.HttpDomain, input: Gateway.DomainUpdate): Flags => ({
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

/** Stores `next` when it moves anything, `route_revision` bumped when routing moved. */
const writeFlags = Effect.fn("Domains.writeFlags")(function* (
  current: Gateway.HttpDomain,
  next: Flags,
  rerouted: boolean,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const provisioning = provisioningMoved(current, next);
  const moved = routingMoved(current, next) || rerouted;
  if (!provisioning && !moved) return false;
  const dnsState = next.provisionDns ? "pending" : null;
  yield* sql`
    UPDATE domain_claim
    SET dns_integration_id = ${next.dnsIntegrationId},
      origin_lock = ${next.originLock ? 1 : 0},
      route_revision = route_revision + ${moved ? 1 : 0},
      dns_provision = ${next.provisionDns ? 1 : 0}, dns_proxied = ${next.proxied ? 1 : 0},
      dns_state = ${provisioning ? dnsState : sql`dns_state`},
      dns_detail = ${provisioning ? null : sql`dns_detail`},
      updated_at = ${now}
    WHERE id = ${current.id}
  `;
  return true;
});

const checkProvisioning = (hostname: string, flags: Flags) => {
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
  if (flags.originLock && flags.provisionDns && !flags.proxied) {
    return Effect.fail(
      invalid(
        hostname,
        "Origin lock admits Cloudflare's edge alone, and the DNS-only records alloco would keep send visitors straight to this node: they would get 403. Turn proxying on, or origin lock off.",
      ),
    );
  }
  return Effect.void;
};

const checkIntegrationChange = Effect.fn("Domains.checkIntegrationChange")(function* (
  org: Ids.OrgId,
  current: Gateway.HttpDomain,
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
  const covers = (panel: string) => (wildcard ? coversOne(hostname, panel) : hostname === panel);
  if (Arr.some(reserved, covers)) {
    return yield* invalid(hostname, "This hostname is reserved for the alloco panel.");
  }
  const now = yield* Clock.currentTimeMillis;
  const left = settings.formerPanels.find(
    (former) => former.until > now && covers(former.hostname),
  );
  if (left !== undefined) {
    const day = DateTime.formatIsoDateUtc(DateTime.makeUnsafe(left.until));
    return yield* invalid(
      hostname,
      `The alloco panel was at ${left.hostname}, and browsers may still send their session there. It can be claimed after ${day}.`,
    );
  }
});

/** Validates a panel hostname, rejecting overlaps that hold their hostname and deleting the claims that only wait. */
const panelHostnameOf = Effect.fn("Domains.panelHostnameOf")(function* (input: string) {
  const sql = yield* SqlClient.SqlClient;
  const checked = Hostnames.check(input);
  if ("problem" in checked) return yield* invalid(input, checked.problem);
  if (checked.wildcard) return yield* invalid(input, "The panel needs one exact hostname.");
  const { hostname } = checked;
  const parent = Str.slice(hostname.indexOf(".") + 1)(hostname);
  const claimed = yield* sql`
    SELECT d.id, p.unit_id, (d.verified_at IS NOT NULL OR d.held_at IS NOT NULL) AS held
    FROM domain_claim d JOIN unit_port p ON p.id = d.port_id
    WHERE d.hostname IN (${hostname}, ${`*.${parent}`})
  `.pipe(Rows.all(PanelOverlapRow));
  if (Arr.some(claimed, (row) => row.held === 1)) {
    return yield* Conflict.make({
      code: "hostname_taken",
      detail: `A domain on this node already holds ${hostname}.`,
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

/**
 * The addresses to keep from being claimed once the panel answers at `hostname`: whoever serves one
 * receives the session cookie of each browser that signed in there and still opens it.
 */
const formerPanelsOf = (
  { panelHostname, formerPanels }: GatewaySettings.Settings,
  hostname: string | null,
  now: number,
) => [
  ...formerPanels.filter((former) => former.until > now && former.hostname !== hostname),
  ...(panelHostname === null || panelHostname === hostname
    ? []
    : [{ hostname: panelHostname, until: now + SESSION_TTL_MS }]),
];

/**
 * Finds other projects' claims colliding with `hostname` (same name or overlapping wildcard zone):
 * with `held`, verified `http` claims and `direct` domains whose zone Cloudflare called active;
 * without, the claims of either kind that still wait. Within a single project, exact claims under
 * its own wildcard are allowed.
 */
const overlapping = (hostname: string, project: Ids.ProjectId, held: boolean) =>
  SqlClient.SqlClient.use((sql) => {
    const wildcard = Str.startsWith("*.")(hostname);
    const name = Hostnames.withoutWildcard(hostname);
    const coveringWildcards = Arr.map(Hostnames.ancestry(name), (zone) => `*.${zone}`);
    return sql`
      SELECT d.id, p.unit_id, u.project_id, d.kind, d.hostname, d.created_at FROM domain_claim d
      JOIN unit_port p ON p.id = d.port_id
      JOIN unit u ON u.id = p.unit_id
      WHERE u.project_id != ${project}
        AND ${
          held
            ? sql`(d.verified_at IS NOT NULL OR d.held_at IS NOT NULL)`
            : sql`(d.verified_at IS NULL AND d.held_at IS NULL)`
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
    const name = Hostnames.withoutWildcard(hostname);
    const coveringWildcards = Arr.map(Hostnames.ancestry(name), (zone) => `*.${zone}`);
    return sql`
      SELECT value AS hostname FROM gateway_fence
      WHERE kind = 'hostname' AND (${sql.or([
        sql`value = ${hostname}`,
        sql.in("value", coveringWildcards),
        ...(wildcard ? [sql`value = ${name}`, sql`value GLOB ${`*.${name}`}`] : []),
      ])})
    `.pipe(Rows.all(HostnameRow));
  });

/**
 * Refuses overlaps with what other projects hold: verified claims, and `direct` domains whose zone
 * was active. Another project's domain is named only to whoever `sees` that project.
 */
const refuseOverlap = Effect.fn("Domains.refuseOverlap")(function* (
  hostname: string,
  project: Ids.ProjectId,
  sees: Sees,
) {
  const [found] = yield* overlapping(hostname, project, true);
  if (found === undefined) return;
  if (found.hostname === hostname) {
    return yield* Conflict.make({
      code: "hostname_taken",
      detail: `${hostname} is already claimed on this node.`,
    });
  }
  const held = (yield* sees(Access.projectScope(found.project_id)))
    ? `${found.hostname} in another project`
    : "a domain held elsewhere on this node";
  return yield* Conflict.make({
    code: "hostname_taken",
    detail: `${hostname} overlaps ${held}. Choose a different domain.`,
  });
});

/** Rejects duplicate claims within `project` or overlaps with what other projects hold. */
const refuseTaken = Effect.fn("Domains.refuseTaken")(function* (
  hostname: string,
  project: Ids.ProjectId,
  sees: Sees,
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
  yield* refuseOverlap(hostname, project, sees);
});

/**
 * Why `org` holds no TCP or UDP port's domain at `hostname`: another organisation proved its zone.
 * Such a domain rests on what Cloudflare says through the claimant's own token alone, so a proof on
 * record stands against it until a node admin revokes the zone.
 */
const provenElsewhere = Effect.fn("Domains.provenElsewhere")(function* (
  org: Ids.OrgId,
  hostname: string,
  integration: Ids.IntegrationId | null,
) {
  const now = yield* Clock.currentTimeMillis;
  const { foreign } = yield* DomainProof.factsOf(org, hostname, integration, now);
  return foreign?.by === "zone"
    ? `${foreign.detail} No other organisation holds a TCP or UDP port's domain in it; a node admin can revoke the proven zone.`
    : null;
});

/** The status to keep of a zone Cloudflare was asked about; `null` when it gave no answer. */
const statusSaid = (seen: Diagnostics.CloudflareSeen) => {
  if ("status" in seen) return seen.status;
  return seen.absent ? DomainProof.UNSEEN : null;
};

const NO_TOKEN: Diagnostics.CloudflareSeen = {
  error: "the integration holds no token",
  absent: false,
};

const sameStanding = (one: Gateway.DnsProvisioning, other: Gateway.DnsProvisioning) =>
  one.state === other.state && one.detail === other.detail;

const sameZone = (
  one: DomainProof.CloudflareZone | null,
  other: DomainProof.CloudflareZone | null,
) =>
  one?.id === other?.id &&
  one?.zone === other?.zone &&
  one?.revision === other?.revision &&
  one?.credential === other?.credential;

/**
 * Where a waiting `direct` claim stands once Cloudflare said `seen` of its zone; `null` when
 * nothing keeps it from holding its hostname.
 */
const directStanding = Effect.fn("Domains.directStanding")(function* (
  claim: DomainDirect.Claim,
  seen: Diagnostics.CloudflareSeen,
) {
  const unheld = (state: Gateway.DnsState, detail: string): Gateway.DnsProvisioning => ({
    state,
    detail,
  });
  const wait = Diagnostics.zoneWait(claim.zone, seen);
  if (wait !== null) return unheld("failed", wait);
  const proven = yield* provenElsewhere(claim.org, claim.hostname, claim.through?.id ?? null);
  if (proven !== null) return unheld("conflict", proven);
  const taken = yield* overlapping(claim.hostname, claim.project, true);
  return taken.length > 0
    ? unheld("conflict", `Another project on this node holds a name ${claim.hostname} overlaps.`)
    : null;
});

/** What the node's own records say of the claim's ownership at `now`, and the proof they give it, if any. */
const standingOf = Effect.fn("Domains.standingOf")(function* (row: HttpRow, now: number) {
  const settings = yield* DomainSettings.read;
  const facts = yield* DomainProof.factsOf(
    row.organisation_id,
    row.hostname,
    row.dns_integration_id,
    now,
  );
  return { settings, facts, proof: DomainProof.standing(facts) };
});

/** Everything a check reads of the node at `now`, before it asks DNS. */
const contextOf = Effect.fn("Domains.contextOf")(function* (id: Ids.DomainClaimId, now: number) {
  const row = yield* selectHttpRows({ id }).pipe(
    Effect.flatMap(Rows.firstOr(() => NotFound.make({ resource: id }))),
  );
  const gateway = yield* GatewaySettings.read;
  return {
    row,
    at: now,
    cloudflare: gateway.settings.cloudflare?.ranges ?? [],
    ...(yield* standingOf(row, now)),
  };
});
type Checked = Effect.Success<ReturnType<typeof contextOf>>;

/**
 * What a proof search came to: the proof, the zone it showed the organisation to hold, what it
 * asked, and the integration Cloudflare answered through when the proof is its answer.
 */
interface Evidence {
  readonly proof: DomainProof.Proof | null;
  readonly witnessed: string | null;
  readonly checks: ReadonlyArray<Gateway.DomainCheck>;
  readonly through: DomainProof.CloudflareZone | null;
}

interface Findings extends Evidence {
  readonly answer: AddressAnswer;
  readonly address: Gateway.DomainCheck;
}

const NO_EVIDENCE: Evidence = { proof: null, witnessed: null, checks: [], through: null };
const TXT: DomainProof.Proof = { method: "txt", zone: null };
const MANUAL: DomainProof.Proof = { method: "manual", zone: null };

/** Whether `now` is the claim `then` was: the same name on the same port, its organisation's still. */
const sameClaim = (then: HttpRow, now: HttpRow) =>
  now.hostname === then.hostname &&
  now.port_id === then.port_id &&
  now.project_id === then.project_id &&
  now.organisation_id === then.organisation_id &&
  now.verification_token === then.verification_token;

/**
 * Whether what a check read before it asked DNS and Cloudflare no longer holds inside the commit
 * that would act on it: the claim is another's, the node's records no longer give the proof they
 * gave, or the integration Cloudflare answered through is not the one it was. The records are read
 * as of the check's own time: the lookups it waited on make no answer it rested on older.
 */
const movedSince = Effect.fn("Domains.movedSince")(function* (checked: Checked, seen: Evidence) {
  const { row } = checked;
  const current = yield* selectHttpRows({ id: row.id }).pipe(
    Effect.flatMap(Rows.firstOr(() => NotFound.make({ resource: row.id }))),
  );
  if (!sameClaim(row, current)) return true;
  if (checked.proof !== null) {
    const stands = yield* standingOf(current, checked.at);
    const proof = stands.proof;
    if (proof?.method !== checked.proof.method || proof.zone !== checked.proof.zone) return true;
    if (DomainProof.approved(stands.facts) !== DomainProof.approved(checked.facts)) return true;
  }
  return seen.through === null
    ? false
    : !(yield* DomainProof.stillHolds(row.organisation_id, row.hostname, seen.through));
});

/**
 * Why a claim whose DNS and proof are in order must still wait, read inside the commit that would
 * serve it: another project holds an overlapping name, or the gateway has not yet let go of the
 * name's old route.
 */
const blockerOf = Effect.fn("Domains.blockerOf")(function* (row: HttpRow) {
  if ((yield* overlapping(row.hostname, row.project_id, true)).length > 0) return "taken" as const;
  return (yield* fencedOverlap(row.hostname)).length > 0 ? ("releasing" as const) : null;
});

/** Deletes the claims of other projects that only wait for a name `hostname` overlaps, returning their deletion events. */
const supersede = Effect.fn("Domains.supersede")(function* (
  hostname: string,
  project: Ids.ProjectId,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const superseded = yield* overlapping(hostname, project, false);
  if (superseded.length > 0) {
    yield* sql`DELETE FROM domain_claim WHERE ${sql.in(
      "id",
      Arr.map(superseded, (rival) => rival.id),
    )}`;
  }
  return waitingClaimsGone(superseded, now);
});

/**
 * Marks a waiting claim verified and served, and deletes the waiting claims of other projects it
 * overlaps, returning their deletion events; `null` when the claim no longer waits.
 */
const activateRow = Effect.fn("Domains.activateRow")(function* (
  row: HttpRow,
  proof: DomainProof.Proof,
  by: Access.Actor | null,
  lastCheck: string | null,
  pointing: boolean,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  // Served before its DNS points here, its warning says so until a check first sees it here.
  const moved = yield* sql`
    UPDATE domain_claim
    SET acme_state = 'active', verified_at = ${now}, verification_method = ${proof.method},
      verification_zone = ${proof.zone}, verification_by = ${by},
      last_check_json = ${lastCheck === null ? sql`last_check_json` : lastCheck},
      dns_lost_at = ${pointing ? null : now},
      dns_lost_detail = ${pointing ? null : DnsWarnings.NOT_POINTING},
      route_revision = route_revision + 1, updated_at = ${now}
    WHERE id = ${row.id} AND hostname = ${row.hostname} AND acme_state = 'waiting_for_dns'
    RETURNING id
  `.pipe(Rows.ids);
  if (moved.length === 0) return null;
  return yield* supersede(row.hostname, row.project_id, now);
});

/** Files that `proof` verified `row` because a node admin approved its hostname, if it did. */
const approvedHistory = (
  row: HttpRow,
  proof: DomainProof.Proof,
  actor: Access.Actor,
  now: number,
) =>
  proof.method === "org_override"
    ? Effect.map(
        DomainProof.appendHistory({
          actor,
          verb: "domain.verified.approved",
          detail: { domainId: row.id, hostname: row.hostname, approvedDomain: proof.zone },
          at: now,
          place: { kind: "unit", unit: row.unit_id },
        }),
        Arr.of,
      )
    : Effect.succeed([]);

/** Whether the claim's last check found its DNS pointing here. */
const pointedLast = (row: HttpRow) =>
  row.last_check?.checks.some((check) => check.check === "address" && check.status === "ok") ===
  true;

/**
 * Verifies and serves a claim just made, whatever its DNS says, when its organisation's approved
 * domains cover it and nothing else stands in its way; returns the events of what it did.
 */
const approveAtClaim = Effect.fn("Domains.approveAtClaim")(function* (
  id: Ids.DomainClaimId,
  actor: Access.Actor,
  now: number,
) {
  const [row] = yield* selectHttpRows({ id });
  if (row === undefined) return [];
  const { proof, facts } = yield* standingOf(row, now);
  if (proof === null || !DomainProof.approved(facts) || (yield* blockerOf(row)) !== null) {
    return [];
  }
  const dropped = (yield* activateRow(row, proof, null, null, false, now)) ?? [];
  return [...dropped, ...(yield* approvedHistory(row, proof, actor, now))];
});

/** Waiting `http` claims, of one organisation or of all. */
const waitingClaims = (org?: Ids.OrgId) =>
  SqlClient.SqlClient.use((sql) =>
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
  const keyRing = yield* KeyRing;
  const secrets = yield* Secrets;
  const cloudflareDns = yield* CloudflareDns;
  const identity = yield* NodeIdentity;
  const due = yield* Queue.unbounded<Ids.DomainClaimId>();
  const checkSoon = (id: Ids.DomainClaimId) => Effect.asVoid(Queue.offer(due, id));
  /** When each claim was last checked since boot: a check that finds nothing new stores nothing. */
  const checkedAt = new Map<Ids.DomainClaimId, number>();
  /** When Cloudflare was last asked about each other organisation's zone: its token is not a claimant's to spend. */
  const rivalAskedAt = new Map<Ids.IntegrationId, number>();

  /** The value of the organisation's own TXT record, the same for as long as the node keeps its key. */
  const zoneTokenOf = (org: Ids.OrgId) =>
    Effect.map(keyRing.hmac("alloco/domain-zone", org), Str.slice(0, 32));

  const toHttp = (row: HttpRow) =>
    Effect.zipWith(
      certificates.of(row.hostname),
      zoneTokenOf(row.organisation_id),
      (observed, zoneToken) =>
        httpDomainOf(row, { observed, zoneToken, checkedAt: checkedAt.get(row.id) }),
    );
  const toDomain = (row: DomainRow): Effect.Effect<Gateway.Domain> =>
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
    authorizer
      .read(principal, (viewer) =>
        Effect.gen(function* () {
          yield* viewer.require("network.read", { scope: Access.unitScope(unit) });
          yield* fetchUnit(unit);
          const value = yield* selectDomains({ unit });
          const routedPortIds = yield* DomainRoutes.routedPortIds(unit);
          return { value, routedPortIds };
        }),
      )
      .pipe(Effect.map(({ cursor, value }) => ({ cursor, ...value })));

  const checkHttpClaim = Effect.fn("Domains.checkHttpClaim")(function* (
    located: { readonly organisationId: Ids.OrgId; readonly projectId: Ids.ProjectId },
    input: Gateway.DomainClaim,
    sees: Sees,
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
      originLock: input.originLock === true,
      provisionDns: input.provisionDns === true,
      proxied: input.proxied === true,
    });
    yield* refuseReserved(hostname, wildcard, configured);
    yield* refuseTaken(hostname, located.projectId, sees);
    return { hostname, integration };
  });

  const checkDirectClaim = Effect.fn("Domains.checkDirectClaim")(function* (
    located: { readonly organisationId: Ids.OrgId; readonly projectId: Ids.ProjectId },
    port: Catalog.UnitPort,
    input: Gateway.DomainClaim,
    sees: Sees,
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
    yield* requireDnsIntegration(located.organisationId, integration, hostname, "direct");
    yield* refuseReserved(hostname, false, configured);
    yield* refuseTaken(hostname, located.projectId, sees);
    const proven = yield* provenElsewhere(located.organisationId, hostname, integration);
    if (proven !== null) return yield* Conflict.make({ code: "hostname_taken", detail: proven });
    return { hostname, integration };
  });

  /** Changing the network of every unit a path route sends requests to, beside the domain's own. */
  const routeChecks = (input: DomainRoutes.Requested) =>
    readDb.read(DomainRoutes.checksFor(input.routes));

  /** Records who changed where a domain's requests go, as routing reaches other units. */
  const routingHistory = (
    actor: Access.Actor,
    domain: Gateway.HttpDomain,
    routing: DomainRoutes.Routing,
    now: number,
  ) =>
    DomainProof.appendHistory({
      actor,
      verb: "domain.routing.changed",
      detail: { domainId: domain.id, hostname: domain.hostname, ...DomainRoutes.detailOf(routing) },
      at: now,
      place: { kind: "unit", unit: domain.unitId },
    });

  const claimed = (
    principal: Principal,
    unit: Ids.UnitId,
    input: Gateway.DomainClaim,
    additionalChecks: ReadonlyArray<Policy.Check>,
  ) =>
    authorizer.run(
      principal,
      "network.write",
      { scope: Access.unitScope(unit) },
      Effect.fn("Domains.claimCommit")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const target = yield* unitIn(proof.targets.scope);
        const located = yield* fetchUnit(target);
        const place = { organisationId: located.organisationId, projectId: located.unit.projectId };
        const port = yield* findPort(target, input.portId);
        const before = yield* primaryDomain(target);
        const id = yield* Ids.make("dom");
        const now = yield* Clock.currentTimeMillis;
        let routing = DomainRoutes.PROXIED;
        let approved: ReadonlyArray<Events.EventDraft> = [];
        if (port.http) {
          if (port.protocol !== "tcp") {
            return yield* invalid(input.hostname, "Domains route to a TCP port marked as HTTP.");
          }
          const { hostname, integration } = yield* checkHttpClaim(
            place,
            input,
            callerReaches(principal),
          );
          routing = yield* DomainRoutes.check(
            place.organisationId,
            hostname,
            DomainRoutes.PROXIED,
            input,
          );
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
          yield* DomainRoutes.write(id, DomainRoutes.PROXIED, routing);
          approved = yield* approveAtClaim(id, actorKey(proof.actor), now);
        } else {
          const { hostname, integration } = yield* checkDirectClaim(
            place,
            port,
            input,
            callerReaches(principal),
          );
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
        const audited =
          domain.kind === "http" && DomainRoutes.moved(DomainRoutes.PROXIED, routing)
            ? [yield* routingHistory(actorKey(proof.actor), domain, routing, now)]
            : [];
        return {
          result: { domain, primary },
          events: [
            domainChanged(domain, now),
            ...primaryEvents(target, primary.changed, now),
            ...audited,
            ...approved,
          ],
          // A `direct` claim's zone is asked about before `claim` answers.
          hotUpdates: [
            routeSignal.wake,
            ...(domain.kind === "direct" ? [] : [checkSoon(id)]),
            dnsRecords.wake,
          ],
        };
      }),
      { additionalChecks },
    );

  const claim: Shape["claim"] = Effect.fn("Domains.claim")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    input: Gateway.DomainClaim,
  ) {
    const checks = yield* routeChecks(input);
    const made = yield* claimed(principal, unit, input, checks);
    if (made.domain.kind !== "direct") return made;
    yield* checkDirect(made.domain.id).pipe(
      Effect.catchCause((cause) => Effect.logWarning("direct domain zone check failed", cause)),
    );
    const domain = yield* readDb.read(fetchDomain(made.domain.unitId, made.domain.id));
    return { ...made, domain };
  });

  /**
   * Makes `current` its unit's primary domain, returning the other domain that was primary before.
   * One that is primary by default is kept as the choice, so no later claim takes its place.
   */
  const makePrimary = Effect.fn("Domains.makePrimary")(function* (
    unit: Ids.UnitId,
    current: Gateway.Domain,
    now: number,
  ) {
    if (Str.startsWith("*.")(current.hostname)) {
      return yield* invalid(
        current.hostname,
        "Choose an exact hostname. A wildcard cannot supply ALLOCO_URL.",
      );
    }
    const sql = yield* SqlClient.SqlClient;
    const before = yield* selectRows({ unit });
    const primary = Arr.filter(before, (row) => row.is_primary === 1);
    if (primary.some((row) => row.id === current.id && row.primary_at !== null)) return [];
    // Keep only the current choice, even if the clock moves backwards.
    yield* sql`
      UPDATE domain_claim SET primary_at = NULL
      WHERE primary_at IS NOT NULL AND port_id IN (SELECT id FROM unit_port WHERE unit_id = ${unit})
    `;
    yield* sql`
      UPDATE domain_claim SET primary_at = ${now}, updated_at = ${now} WHERE id = ${current.id}
    `;
    const demoted = Arr.filter(primary, (row) => row.id !== current.id);
    return yield* Effect.forEach(demoted, (row) => fetchDomain(unit, row.id), { concurrency: 1 });
  });

  const update: Shape["update"] = (principal, unit, id, input) =>
    Effect.flatMap(routeChecks(input), (additionalChecks) =>
      updated(principal, unit, id, input, additionalChecks),
    );

  const updated = (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
    input: Gateway.DomainUpdate,
    additionalChecks: ReadonlyArray<Policy.Check>,
  ) =>
    authorizer.run(
      principal,
      "network.write",
      { scope: Access.unitScope(unit) },
      Effect.fn("Domains.update")(function* (proof) {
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
        const routing = yield* DomainRoutes.check(
          located.organisationId,
          current.hostname,
          current,
          input,
        );
        const now = yield* Clock.currentTimeMillis;
        const rerouted = DomainRoutes.moved(current, routing);
        if (rerouted) yield* DomainRoutes.write(id, current, routing);
        const gatewayChanged = yield* writeFlags(current, next, rerouted, now);
        const demoted = input.primary === true ? yield* makePrimary(target, current, now) : [];
        const domain = yield* fetchDomain(target, id);
        const audited =
          rerouted && domain.kind === "http"
            ? [yield* routingHistory(actorKey(proof.actor), domain, routing, now)]
            : [];
        return {
          result: domain,
          events: [
            domainChanged(domain, now),
            ...Arr.map(demoted, (other) => domainChanged(other, now)),
            ...primaryEvents(target, demoted.length > 0, now),
            ...audited,
          ],
          // Choosing a primary changes template inputs only.
          hotUpdates: gatewayChanged ? [routeSignal.wake, dnsRecords.wake, checkSoon(id)] : [],
        };
      }),
      { additionalChecks },
    );

  const release: Shape["release"] = (principal, unit, id) =>
    authorizer.run(
      principal,
      "network.write",
      { scope: Access.unitScope(unit) },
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
          events: [
            resourceDeleted({ scope: Access.unitScope(target), resourceId: id, now }),
            ...primaryEvents(target, before !== after, now),
          ],
          hotUpdates: [
            routeSignal.wake,
            dnsRecords.wake,
            Effect.sync(() => void checkedAt.delete(id)),
          ],
        };
      }),
    );

  /**
   * A `direct` domain takes only another Cloudflare integration whose zone holds its hostname, and
   * being its unit's primary.
   */
  const updateDirect = Effect.fn("Domains.updateDirect")(function* (
    org: Ids.OrgId,
    current: Gateway.DirectDomain,
    input: Gateway.DomainUpdate,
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
      yield* requireDnsIntegration(org, integration, current.hostname, "direct");
      yield* sql`
        UPDATE domain_claim
        SET dns_integration_id = ${integration}, dns_state = 'pending', dns_detail = NULL,
          updated_at = ${now}
        WHERE id = ${current.id}
      `;
    }
    const demoted = input.primary === true ? yield* makePrimary(current.unitId, current, now) : [];
    const domain = yield* fetchDomain(current.unitId, current.id);
    return {
      result: domain,
      events: [
        domainChanged(domain, now),
        ...Arr.map(demoted, (other) => domainChanged(other, now)),
        ...primaryEvents(current.unitId, demoted.length > 0, now),
      ],
      // A claim that waits is asked about again through the integration it now has. Choosing a
      // primary changes template inputs only.
      hotUpdates: integration === undefined ? [] : [dnsRecords.wake, checkSoon(current.id)],
    };
  });

  const cloudflareSeen = (
    zone: Pick<DomainProof.CloudflareZone, "credential" | "zone">,
    within: Within,
  ) =>
    within<Diagnostics.CloudflareSeen>(
      secrets.decryptVersion(zone.credential).pipe(
        Effect.flatMap((token) => cloudflareDns.readZone(token, zone.zone)),
        Effect.match({
          onFailure: (error) =>
            error._tag === "CloudflareDnsError"
              ? { error: error.detail, absent: error.status === 404 }
              : { error: "the integration's token cannot be read", absent: false },
          onSuccess: ({ status }) => ({ status }),
        }),
      ),
      CLOUDFLARE_TIMEOUT,
      (error) => ({ error, absent: false }),
    );

  /** Asks Cloudflare whether one of the organisation's own integrations holds the hostname in an active zone. */
  const cloudflareProof = Effect.fn("Domains.cloudflareProof")(function* (
    zones: ReadonlyArray<DomainProof.CloudflareZone>,
    within: Within,
  ) {
    const checks: Array<Gateway.DomainCheck> = [];
    for (const zone of Arr.take(zones, 2)) {
      const seen = yield* cloudflareSeen(zone, within);
      const check = Diagnostics.cloudflareCheck(zone.zone, seen);
      checks.push(check);
      if (check.status === "ok") {
        const held: Evidence = {
          proof: { method: "cloudflare", zone: zone.zone },
          witnessed: null,
          checks,
          through: zone,
        };
        return held;
      }
    }
    const none: Evidence = { ...NO_EVIDENCE, checks };
    return none;
  });

  const txtWithin = (session: Session, within: Within, name: string, share: Duration.Duration) =>
    within<TxtAnswer>(session.txt(name), share, (error) => ({
      name,
      resolver: null,
      error,
      values: [],
    }));

  /**
   * Looks for the claim's own TXT record, and for the organisation's at the apex of the hostname's
   * zone. Either one at the apex shows the organisation to hold the zone. Once the claim's own
   * record proves it, the apex's is looked for only briefly: it can add the zone, never the proof.
   */
  const txtProof = Effect.fn("Domains.txtProof")(function* (
    row: HttpRow,
    zone: string | null,
    session: Session,
    within: Within,
  ) {
    const own = verificationOf(row.hostname, row.verification_token);
    const asked = yield* txtWithin(session, within, own.name, LOOKUP_TIMEOUT);
    const txt = Diagnostics.txtCheck("txt", asked, own.value);
    const proof = txt.status === "ok" ? TXT : null;
    if (zone === null) {
      const lone: Evidence = { ...NO_EVIDENCE, proof, checks: [txt] };
      return lone;
    }
    const zoneToken = yield* zoneTokenOf(row.organisation_id);
    const apex = verificationOf(zone, zoneToken);
    const atApex = apex.name === own.name;
    const zoneTxt = Diagnostics.txtCheck(
      "zone_txt",
      atApex
        ? asked
        : yield* txtWithin(
            session,
            within,
            apex.name,
            proof === null ? LOOKUP_TIMEOUT : OPTIONAL_TIMEOUT,
          ),
      apex.value,
    );
    const proven = zoneTxt.status === "ok";
    const found: Evidence = {
      proof: proof ?? (proven ? { method: "zone", zone } : null),
      witnessed: proven || (proof !== null && atApex) ? zone : null,
      checks: [txt, zoneTxt],
      through: null,
    };
    return found;
  });

  const evidenceOf = Effect.fn("Domains.evidenceOf")(function* (
    checked: Checked,
    session: Session,
    within: Within,
  ) {
    if (checked.proof !== null) {
      const standing: Evidence = { ...NO_EVIDENCE, proof: checked.proof };
      return standing;
    }
    const held = yield* cloudflareProof(checked.facts.cloudflare, within);
    if (held.proof !== null) return held;
    const published = yield* txtProof(checked.row, checked.facts.zone, session, within);
    const all: Evidence = { ...published, checks: [...held.checks, ...published.checks] };
    return all;
  });

  const findingsOf = (checked: Checked, answer: AddressAnswer, evidence: Evidence): Findings => ({
    ...evidence,
    answer,
    address: Diagnostics.addressCheck(answer, identity.addresses, checked.cloudflare),
  });

  /**
   * Asks DNS, and Cloudflare, what the claim needs known. A waiting claim's ownership is only sought
   * while unproven. Each question has its own time within the check's: one left unanswered is
   * recorded as such, and takes nothing from what the others found.
   */
  const inspect = Effect.fn("Domains.inspect")(function* (checked: Checked, within: Within) {
    const name = probeName(checked.row.hostname);
    const session = yield* dns.session(checked.settings.dnsResolvers);
    const answer = yield* within<AddressAnswer>(
      session.addresses(name, checked.cloudflare),
      LOOKUP_TIMEOUT,
      (error) => ({ name, resolver: null, error, records: [] }),
    );
    const evidence =
      checked.row.acme_state === "active"
        ? NO_EVIDENCE
        : yield* evidenceOf(checked, session, within);
    return findingsOf(checked, answer, evidence);
  });

  const lastCheckOf = (
    checked: Checked,
    seen: Findings,
    now: number,
    stands: { readonly active: boolean; readonly held: Diagnostics.Held | null },
  ): Gateway.DomainLastCheck => {
    const { row } = checked;
    return {
      checkedAt: DateTime.makeUnsafe(now),
      summary: Diagnostics.summarize({
        ...stands,
        address: seen.address,
        proofs: seen.checks,
        proof: seen.proof?.method ?? row.verification_method,
        foreign: DomainProof.hindrance(checked.facts),
      }),
      checks: [seen.address, ...seen.checks],
      warnings: Diagnostics.originLockWarnings(
        {
          hostname: row.hostname,
          originLock: row.origin_lock === 1,
          provisionDns: row.dns_provision === 1,
          proxied: row.dns_proxied === 1,
        },
        seen.answer,
      ),
    };
  };

  const timeless = (lastCheck: Gateway.DomainLastCheck) =>
    Effect.orDie(encodeLastCheck({ ...lastCheck, checkedAt: EPOCH }));

  /**
   * Stores what a check found, and `warning` as the claim's `dnsWarning`. A check nobody asked for
   * that found what the last one did stores nothing: the claim only remembers when it ran.
   */
  const record = Effect.fn("Domains.record")(function* (
    row: HttpRow,
    lastCheck: Gateway.DomainLastCheck,
    warning: string | null,
    asked: boolean,
  ) {
    const warned = warning !== row.dns_lost_detail;
    const same =
      row.last_check !== null && (yield* timeless(row.last_check)) === (yield* timeless(lastCheck));
    if (same && !warned && !asked) return;
    const json = yield* Effect.orDie(encodeLastCheck(lastCheck));
    yield* authorizer.runSystem(
      !warned
        ? "domain DNS checked"
        : warning === null
          ? row.dns_lost_detail === DnsWarnings.NOT_POINTING
            ? "domain DNS points at the node"
            : "domain DNS points at the node again"
          : "domain DNS moved away",
      "network.write",
      { scope: Access.unitScope(row.unit_id) },
      Effect.fn("Domains.recordCommit")(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = yield* Clock.currentTimeMillis;
        const moved = yield* sql`
          UPDATE domain_claim
          SET last_check_json = ${json},
            dns_lost_at = ${warning === null ? null : sql`COALESCE(dns_lost_at, ${now})`},
            dns_lost_detail = ${warning},
            updated_at = ${warned ? now : sql`updated_at`}
          WHERE id = ${row.id} AND acme_state = ${row.acme_state}
          RETURNING id
        `.pipe(Rows.ids);
        if (moved.length === 0) return { result: undefined };
        const changed = yield* fetchHttp({ unit: row.unit_id, id: row.id });
        return { result: undefined, events: [domainChanged(changed, now)] };
      }),
    );
  });

  /** Records `zone` as proven by the claim's organisation, unless an organisation already holds it. */
  const proveZone = Effect.fn("Domains.proveZone")(function* (
    row: HttpRow,
    zone: string | null,
    now: number,
  ) {
    if (zone === null || !(yield* DomainProof.recordZone(zone, row.organisation_id, now))) {
      return [];
    }
    return [
      yield* DomainProof.appendHistory({
        actor: "system",
        verb: "domain.zone.proven",
        detail: { zone, hostname: row.hostname },
        at: now,
        place: { kind: "org", org: row.organisation_id },
      }),
    ];
  });

  /**
   * Serves a waiting claim whose ownership `proof` established, once its DNS points here unless
   * its hostname is approved.
   */
  const activate = (checked: Checked, seen: Findings, proof: DomainProof.Proof) => {
    const { row } = checked;
    return authorizer.runSystem(
      "domain DNS points at the node",
      "network.write",
      { scope: Access.unitScope(row.unit_id) },
      Effect.fn("Domains.activateCommit")(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = yield* Clock.currentTimeMillis;
        const held = (yield* movedSince(checked, seen)) ? "moved" : yield* blockerOf(row);
        const lastCheck = lastCheckOf(checked, seen, now, { active: held === null, held });
        const json = yield* Effect.orDie(encodeLastCheck(lastCheck));
        if (held !== null) {
          yield* sql`
            UPDATE domain_claim SET last_check_json = ${json}
            WHERE id = ${row.id} AND acme_state = 'waiting_for_dns'
          `;
          return { result: row.acme_state };
        }
        const dropped = yield* activateRow(
          row,
          proof,
          null,
          json,
          seen.address.status === "ok",
          now,
        );
        const active = yield* fetchHttp({ unit: row.unit_id, id: row.id });
        // Another check of the same claim got there first: say what it left.
        if (dropped === null) return { result: active.acmeState };
        const proven = yield* proveZone(row, seen.witnessed, now);
        const approved = yield* approvedHistory(row, proof, "system", now);
        return {
          result: active.acmeState,
          events: [domainChanged(active, now), ...dropped, ...proven, ...approved],
          hotUpdates: [routeSignal.wake],
        };
      }),
    );
  };

  /**
   * Asks Cloudflare what it now calls each of `rivals`' zones, and keeps every answer as of when it
   * was asked: a status, or that the token reads no such zone. One that cannot be had leaves the
   * last answer as old as it was.
   */
  const askRivals = Effect.fn("Domains.askRivals")(function* (
    rivals: ReadonlyArray<DomainProof.Rival>,
    within: Within,
  ) {
    const answers = yield* Effect.forEach(
      rivals,
      (rival) =>
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis;
          const seen = yield* cloudflareSeen(rival, within);
          const status = statusSaid(seen);
          return status === null ? [] : [{ rival, status, at }];
        }),
      { concurrency: "unbounded" },
    );
    const said = Arr.flatten(answers);
    if (said.length === 0) return;
    yield* authorizer.runSystem("Cloudflare zone status read", "network.write", {}, () =>
      Effect.as(
        Effect.forEach(
          said,
          ({ rival, status, at }) => DomainProof.recordZoneStatus(rival, status, at),
          {
            concurrency: 1,
            discard: true,
          },
        ),
        { result: undefined },
      ),
    );
  });

  /**
   * Everything a check reads of the node, once Cloudflare has been asked anew about the zones of
   * other organisations that could decide a waiting claim. Those it could not ask, or got no
   * answer about, leave the claim without a proofless way until a later check hears of them.
   */
  const settled = Effect.fn("Domains.settled")(function* (id: Ids.DomainClaimId, within: Within) {
    const now = yield* Clock.currentTimeMillis;
    const read = yield* readDb.read(contextOf(id, now));
    if (read.row.acme_state === "active") return read;
    const rivals = DomainProof.unsettled(read.facts, now, rivalAskedAt);
    if (rivals.length === 0) return read;
    for (const rival of rivals) rivalAskedAt.set(rival.id, now);
    yield* askRivals(rivals, within);
    const answered = yield* Clock.currentTimeMillis;
    return yield* readDb.read(contextOf(id, answered));
  });

  const check = Effect.fn("Domains.check")(function* (id: Ids.DomainClaimId, asked: boolean) {
    const within = yield* budget;
    const checked = yield* settled(id, within);
    const { row } = checked;
    const seen = yield* inspect(checked, within);
    const now = yield* Clock.currentTimeMillis;
    const pointing = seen.address.status === "ok";
    const ready =
      row.acme_state === "waiting_for_dns" &&
      seen.proof !== null &&
      (pointing || DomainProof.approved(checked.facts));
    const state =
      ready && seen.proof !== null ? yield* activate(checked, seen, seen.proof) : row.acme_state;
    if (state === row.acme_state) {
      const active = row.acme_state === "active";
      // A resolver that could not be asked says nothing of where the name points: the warning stays as it was.
      const warning =
        !active || pointing
          ? null
          : seen.address.status === "lookup_failed" ||
              row.dns_lost_detail === DnsWarnings.NOT_POINTING
            ? row.dns_lost_detail
            : DnsWarnings.MOVED;
      if (!ready) {
        yield* record(row, lastCheckOf(checked, seen, now, { active, held: null }), warning, asked);
      }
    }
    checkedAt.set(id, now);
    return state;
  });

  const checkDns: Shape["checkDns"] = (id) => check(id, false);

  /**
   * Asks Cloudflare whether a waiting `direct` claim's zone is active. Once it is, and no other
   * organisation proved the zone or holds an overlapping name, the claim holds its hostname and the
   * waiting claims of other projects it overlaps go; until then its `dns` says what it waits for.
   * `null` when `id` is no `direct` claim.
   */
  const checkDirect = Effect.fn("Domains.checkDirect")(function* (id: Ids.DomainClaimId) {
    const read = yield* readDb.read(DomainDirect.find(id));
    if (Option.isNone(read)) return null;
    const claim = read.value;
    if (claim.held) return "held" as const;
    const { through } = claim;
    const within = yield* budget;
    const asked = yield* Clock.currentTimeMillis;
    const seen = through === null ? NO_TOKEN : yield* cloudflareSeen(through, within);
    const stands = yield* readDb.read(directStanding(claim, seen));
    if (stands !== null && sameStanding(stands, claim.dns)) return "waiting" as const;
    return yield* authorizer.runSystem(
      "direct domain's Cloudflare zone read",
      "network.write",
      { scope: Access.unitScope(claim.unit) },
      Effect.fn("Domains.checkDirectCommit")(function* () {
        const now = yield* Clock.currentTimeMillis;
        const found = yield* DomainDirect.find(id);
        if (Option.isNone(found)) return { result: null };
        const current = found.value;
        if (current.held) return { result: "held" as const };
        // Cloudflare answered through an integration that is no longer the claim's: the next check asks anew.
        if (!sameZone(current.through, through)) return { result: "waiting" as const };
        const said = statusSaid(seen);
        if (through !== null && said !== null) {
          yield* DomainProof.recordZoneStatus(through, said, asked);
        }
        const changed = resourceChanged({
          scope: Access.unitScope(current.unit),
          resourceId: id,
          revision: null,
          kind: "domain",
          now,
        });
        const standing = yield* directStanding(current, seen);
        if (standing !== null) {
          if (sameStanding(standing, current.dns)) return { result: "waiting" as const };
          yield* DomainDirect.wait(id, standing, now);
          return { result: "waiting" as const, events: [changed] };
        }
        yield* DomainDirect.hold(id, now);
        const dropped = yield* supersede(current.hostname, current.project, now);
        return {
          result: "held" as const,
          events: [...(current.dns.detail === null ? [] : [changed]), ...dropped],
          hotUpdates: [dnsRecords.wake, routeSignal.wake],
        };
      }),
    );
  });

  const retryDirect = (
    proof: Parameters<Parameters<typeof authorizer.record>[1]>[0],
    target: Ids.UnitId,
    current: Gateway.DirectDomain,
  ) =>
    authorizer.record(
      proof,
      Effect.fn("Domains.retryDirect")(function* () {
        const sql = yield* SqlClient.SqlClient;
        if (current.dns.state !== "conflict" && current.dns.state !== "failed") {
          return { result: current, hotUpdates: [dnsRecords.retry] };
        }
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          UPDATE domain_claim SET dns_state = 'pending', dns_detail = NULL, updated_at = ${now}
          WHERE id = ${current.id}
        `;
        const domain = yield* fetchDomain(target, current.id);
        return {
          result: domain,
          events: [domainChanged(domain, now)],
          hotUpdates: [dnsRecords.retry],
        };
      }),
    );

  const retry: Shape["retry"] = Effect.fn("Domains.retry")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
  ) {
    const proof = yield* authorizer.authorize(principal, "network.write", {
      scope: Access.unitScope(unit),
    });
    const target = yield* unitIn(proof.targets.scope);
    const current = yield* readDb.read(fetchDomain(target, id));
    if (current.kind === "direct") {
      const waits = (yield* checkDirect(id)) !== "held";
      const direct = yield* readDb.read(fetchDomain(target, id));
      return waits || direct.kind !== "direct" ? direct : yield* retryDirect(proof, target, direct);
    }
    yield* dnsRecords.retry;
    yield* check(id, true);
    return yield* readDb.read(fetchDomain(target, id));
  });

  const verify: Shape["verify"] = Effect.fn("Domains.verify")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
  ) {
    const located = yield* readDb.read(fetchUnit(unit));
    return yield* authorizer.run(
      principal,
      "org.setDomainVerification",
      { org: located.organisationId },
      Effect.fn("Domains.verifyCommit")(function* (proof) {
        const [row] = yield* selectRows({ unit, id });
        if (row === undefined || (yield* fetchUnit(unit)).organisationId !== proof.targets.org) {
          return yield* NotFound.make({ resource: id });
        }
        if (row.kind === "direct") {
          return yield* invalid(
            row.hostname,
            "A TCP or UDP port's domain rests on its Cloudflare integration: there is nothing to verify.",
          );
        }
        if (row.acme_state === "active") return { result: yield* toHttp(row) };
        const now = yield* Clock.currentTimeMillis;
        const facts = yield* DomainProof.factsOf(
          row.organisation_id,
          row.hostname,
          row.dns_integration_id,
          now,
        );
        // A proven zone is its organisation's; what an integration holds, a node admin may overrule.
        const proven = facts.foreign?.by === "zone" ? facts.foreign.detail : null;
        const blocker = proven === null ? yield* blockerOf(row) : null;
        if (proven !== null || blocker === "taken") {
          return yield* Conflict.make({
            code: "hostname_taken",
            detail:
              proven === null
                ? `${row.hostname} overlaps a name another project holds.`
                : `${proven} ${row.hostname} cannot be handed to this organisation without proof.`,
          });
        }
        if (blocker !== null) {
          return yield* Conflict.make({
            code: "hostname_taken",
            detail: `The gateway is still letting go of ${row.hostname}'s previous route. Try again in a moment.`,
          });
        }
        const by = actorKey(proof.actor);
        const dropped = (yield* activateRow(row, MANUAL, by, null, pointedLast(row), now)) ?? [];
        const audited = yield* DomainProof.appendHistory({
          actor: by,
          verb: "domain.verified.manually",
          detail: {
            domainId: row.id,
            hostname: row.hostname,
            ...(facts.foreign === null ? {} : { despite: facts.foreign.detail }),
          },
          at: now,
          place: { kind: "unit", unit: row.unit_id },
        });
        const domain = yield* fetchHttp({ unit, id });
        return {
          result: domain,
          events: [domainChanged(domain, now), ...dropped, audited],
          hotUpdates: [routeSignal.wake],
        };
      }),
    );
  });

  const orgVerificationOf = Effect.fn("Domains.orgVerificationOf")(function* (org: Ids.OrgId) {
    const approval = yield* DomainProof.approvalOf(org);
    const zoneToken = yield* zoneTokenOf(org);
    const verification: Gateway.OrgDomainVerification = {
      organisationId: org,
      approvedDomains: approval.hostnames,
      zoneRecordValue: verificationOf("", zoneToken).value,
      zones: yield* DomainProof.zonesOf(org),
      revision: approval.revision,
      updatedAt: approval.updatedAt === null ? null : DateTime.makeUnsafe(approval.updatedAt),
    };
    return verification;
  });

  const orgVerification: Shape["orgVerification"] = (principal, org) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.require("network.read", { scope: Access.orgScope(org) }),
        orgVerificationOf(org),
      ),
    );

  const setOrgVerification: Shape["setOrgVerification"] = (principal, org, input) =>
    authorizer.run(
      principal,
      "org.setDomainVerification",
      { org },
      Effect.fn("Domains.setOrgVerification")(function* (proof) {
        const target = proof.targets.org;
        const now = yield* Clock.currentTimeMillis;
        const { before, after } = yield* DomainProof.writeApproval(target, input, now);
        const audited = yield* DomainProof.appendHistory({
          actor: actorKey(proof.actor),
          verb: "domain.approved.changed",
          detail: {
            approvedDomains: Arr.join(after.hostnames, ", "),
            previousApprovedDomains: Arr.join(before.hostnames, ", "),
          },
          at: now,
          place: { kind: "org", org: target },
        });
        const waiting = yield* waitingClaims(target);
        return {
          result: yield* orgVerificationOf(target),
          events: [audited],
          hotUpdates: Arr.map(waiting, (claim) => checkSoon(claim.id)),
        };
      }),
    );

  const revokeZone: Shape["revokeZone"] = (principal, org, zone) =>
    authorizer.run(
      principal,
      "org.setDomainVerification",
      { org },
      Effect.fn("Domains.revokeZone")(function* (proof) {
        const target = proof.targets.org;
        if (!(yield* DomainProof.revokeZone(target, zone))) {
          return yield* NotFound.make({ resource: zone });
        }
        const now = yield* Clock.currentTimeMillis;
        const audited = yield* DomainProof.appendHistory({
          actor: actorKey(proof.actor),
          verb: "domain.zone.revoked",
          detail: { zone },
          at: now,
          place: { kind: "org", org: target },
        });
        return { result: undefined, events: [audited] };
      }),
    );

  const settings: Shape["settings"] = (principal) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(viewer.require("system.read", {}), DomainSettings.read),
    );

  const updateSettings: Shape["updateSettings"] = (principal, input) =>
    authorizer.run(
      principal,
      "node.settings.update",
      {},
      Effect.fn("Domains.updateSettings")(function* (proof) {
        const now = yield* Clock.currentTimeMillis;
        const { before, after } = yield* DomainSettings.write(input, now);
        const audited = yield* DomainProof.appendHistory({
          actor: actorKey(proof.actor),
          verb: "domain.settings.changed",
          detail: {
            dnsResolvers: Arr.join(after.dnsResolvers, ", "),
            previousDnsResolvers: Arr.join(before.dnsResolvers, ", "),
          },
          at: now,
          place: { kind: "node" },
        });
        const waiting = yield* waitingClaims();
        return {
          result: after,
          events: [audited],
          hotUpdates: Arr.map(waiting, (claim) => checkSoon(claim.id)),
        };
      }),
    );

  const checkAllIn = Effect.fn("Domains.checkAllIn")(function* (state: Gateway.AcmeState) {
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
        checkDns(id).pipe(Effect.catchTags({ NotFound: () => Effect.succeed("gone" as const) })),
      { concurrency: 4 },
    );
  });

  const checkServed: Shape["checkServed"] = Effect.gen(function* () {
    yield* checkAllIn("active");
    return yield* readDb.read(
      SqlClient.SqlClient.use((sql) =>
        Rows.count(sql`
          SELECT count(*) AS count FROM domain_claim WHERE kind = 'http' AND dns_lost_at IS NOT NULL
        `),
      ),
    );
  });

  const checkWaiting: Shape["checkWaiting"] = Effect.gen(function* () {
    const states = yield* checkAllIn("waiting_for_dns");
    const direct = yield* readDb.read(DomainDirect.waiting);
    yield* Effect.forEach(direct, ({ id }) => checkDirect(id), { concurrency: 4, discard: true });
    return Arr.filter(states, (state) => state === "active").length;
  });

  // These loops outlive the span this layer is built under: each round starts its own trace, or
  // every check the node ever runs would join one endless trace.
  yield* checkServed.pipe(
    Effect.withSpan("Domains.checkServed", { root: true }),
    Effect.catchCause((cause) => Effect.logWarning("active domain DNS check failed", cause)),
    Effect.delay(SERVED_CHECK_EVERY),
    Loops.forever,
    Background.forkScoped,
  );

  const checkQueued = Effect.fn("Domains.checkQueued", { root: true })(function* (
    id: Ids.DomainClaimId,
  ) {
    if ((yield* checkDirect(id)) === null) yield* checkDns(id);
  });

  yield* Queue.take(due).pipe(
    Effect.flatMap((id) => Effect.ignore(checkQueued(id))),
    Loops.forever,
    Background.forkScoped,
  );

  const stored = yield* Effect.orDie(readDb.read(GatewaySettings.read));
  const panel = yield* Ref.make(stored.settings.panelHostname);

  const setPanelHostname: Shape["setPanelHostname"] = (principal, input) =>
    authorizer.run(
      principal,
      "node.settings.update",
      {},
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
            formerPanels: formerPanelsOf(settings, hostname, now),
            panelDnsIntegrationId: integration,
            panelOriginLock: hostname !== null && (input.originLock ?? settings.panelOriginLock),
          },
          now,
        );
        return {
          result: revision,
          events: waitingClaimsGone(reserved?.dropped ?? [], now),
          hotUpdates: [Ref.set(panel, hostname), routeSignal.wake],
        };
      }),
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
    verify,
    orgVerification,
    setOrgVerification,
    revokeZone,
    settings,
    updateSettings,
  });
});

export const layer = (options: Options = {}) => Layer.effect(Domains, make(options));
