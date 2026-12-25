import { Access, Gateway, Ids, type Catalog } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { fetchIntegration } from "#catalog/IntegrationService.ts";
import { selectPorts } from "#catalog/UnitRows.ts";
import { callerReaches } from "#catalog/UnitService.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound, Conflict } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { verificationOf } from "./DnsRecords.ts";
import * as Zones from "./DnsZones.ts";
import * as DomainProof from "./DomainProof.ts";
import * as DomainRoutes from "./DomainRoutes.ts";
import { invalid } from "./DomainRows.ts";
import * as GatewaySettings from "./GatewaySettings.ts";
import * as Hostnames from "./Hostnames.ts";

type Sees = ReturnType<typeof callerReaches>;

/** Stand-in subdomain used to probe A/AAAA records for wildcard claims. */
const WILDCARD_PROBE = "alloco-dns-check";

const HostnameRow = Schema.Struct({ hostname: Schema.String });

const OverlapRow = Schema.Struct({
  id: Ids.DomainClaimId,
  unit_id: Ids.UnitId,
  project_id: Ids.ProjectId,
  kind: Schema.Literals(["http", "direct"]),
  hostname: Schema.String,
  created_at: Schema.Int,
});

const verificationName = (hostname: string) => verificationOf(hostname, "").name;

export const probeName = (hostname: string) =>
  Str.startsWith("*.")(hostname)
    ? `${WILDCARD_PROBE}.${Hostnames.withoutWildcard(hostname)}`
    : hostname;

const coversOne = (pattern: string, hostname: string) => {
  const suffix = `.${Hostnames.withoutWildcard(pattern)}`;
  if (!Str.endsWith(suffix)(hostname)) return false;
  const label = Str.slice(0, hostname.length - suffix.length)(hostname);
  return label !== "" && !Str.includes(".")(label);
};

export const findPort = Effect.fn("Domains.findPort")(function* (
  unit: Ids.UnitId,
  port: Ids.PortId,
) {
  const ports = yield* selectPorts(unit);
  const found = Arr.findFirst(ports, (candidate) => candidate.id === port);
  if (found._tag === "None") return yield* NotFound.make({ resource: port });
  return found.value;
});

export const requireDnsIntegration = Effect.fn("Domains.requireDnsIntegration")(function* (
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

export const refuseHttpOnly = (hostname: string, input: Gateway.DomainUpdate) => {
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

export const flagsAfter = (current: Gateway.HttpDomain, input: Gateway.DomainUpdate): Flags => ({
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
export const writeFlags = Effect.fn("Domains.writeFlags")(function* (
  current: Gateway.HttpDomain,
  next: Flags,
  rerouted: boolean,
  now: number,
) {
  const sql = yield* WriteSql;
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

export const checkProvisioning = (hostname: string, flags: Flags) => {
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

export const checkIntegrationChange = Effect.fn("Domains.checkIntegrationChange")(function* (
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

/**
 * Finds other projects' claims colliding with `hostname` (same name or overlapping wildcard zone):
 * with `held`, verified `http` claims and `direct` domains whose zone Cloudflare called active;
 * without, the claims of either kind that still wait. Within a single project, exact claims under
 * its own wildcard are allowed.
 */
export const overlapping = (hostname: string, project: Ids.ProjectId, held: boolean) =>
  ReadSql.use((sql) => {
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
export const fencedOverlap = (hostname: string) =>
  ReadSql.use((sql) => {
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

const refuseTaken = Effect.fn("Domains.refuseTaken")(function* (
  hostname: string,
  project: Ids.ProjectId,
  sees: Sees,
) {
  const sql = yield* ReadSql;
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
 * Returns why `org` cannot hold a `direct` domain at `hostname` when another organisation proved its
 * zone. A `direct` domain is checked only with the claimant's own Cloudflare token, so the recorded
 * proof wins until a node admin revokes the zone.
 */
export const provenElsewhere = Effect.fn("Domains.provenElsewhere")(function* (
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

interface ClaimRulesDependencies {
  readonly configured: ReadonlyArray<string>;
}

export const makeClaimRules = ({ configured }: ClaimRulesDependencies) => {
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

  return { checkHttpClaim, checkDirectClaim };
};

export type ClaimRules = ReturnType<typeof makeClaimRules>;
