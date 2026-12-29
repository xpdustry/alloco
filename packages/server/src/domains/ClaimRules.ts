/** What a claim or a change of one may ask for. */
import { Access, type Catalog, Gateway, type Ids } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";

import { fetchIntegration } from "#catalog/Integrations.ts";
import type { callerReaches } from "#catalog/Units.ts";
import { ReadSql } from "#store/ReadSql.ts";
import { Conflict } from "#store/StoreErrors.ts";

import { factsOf, overlapping } from "./DomainProof.ts";
import * as DomainRoutes from "./DomainRoutes.ts";
import { type Claim, invalid } from "./DomainRows.ts";
import * as GatewaySettings from "./GatewaySettings.ts";
import * as Hostnames from "./Hostnames.ts";

export const taken = (detail: string) => Conflict.make({ code: "hostname_taken", detail });

export const requireDnsIntegration = Effect.fn("Domains.requireDnsIntegration")(function* (
  org: Ids.OrgId,
  id: Ids.IntegrationId,
  hostname: string,
) {
  const integration = yield* fetchIntegration(org, id);
  if (integration.kind !== "cloudflare" || !integration.hasCredential) {
    return yield* invalid(hostname, "This needs a Cloudflare integration with a token.");
  }
  if (!Hostnames.covers(integration.address, hostname)) {
    return yield* invalid(hostname, `The integration only edits the ${integration.address} zone.`);
  }
});

/** Refuses what only the gateway can do for a domain it does not serve. */
export const refuseHttpOnly = (hostname: string, input: Gateway.DomainUpdate) => {
  const problem = DomainRoutes.asksRouting(input)
    ? "Redirects and path routes are the gateway's, which serves HTTP ports, not TCP or UDP ports."
    : input.originLock === true
      ? "Origin lock guards HTTP ports the gateway serves, not TCP or UDP ports."
      : input.proxied === true
        ? "Cloudflare's proxy carries HTTP only; a TCP or UDP port's records stay DNS-only."
        : input.provisionDns === false
          ? "A TCP or UDP port's domain is its DNS records; alloco always keeps them."
          : undefined;
  return problem === undefined ? Effect.void : Effect.fail(invalid(hostname, problem));
};

export type Flags = Pick<
  Gateway.HttpDomain,
  "dnsIntegrationId" | "originLock" | "provisionDns" | "proxied"
>;

const NO_FLAGS: Flags = {
  dnsIntegrationId: null,
  originLock: false,
  provisionDns: false,
  proxied: false,
};

/** `current` with what `input` changes, once that is a set of flags that works. */
export const checkFlags = Effect.fn("Domains.checkFlags")(function* (
  org: Ids.OrgId,
  hostname: string,
  current: Flags,
  input: Gateway.DomainUpdate,
) {
  const next: Flags = {
    dnsIntegrationId:
      input.dnsIntegrationId === undefined ? current.dnsIntegrationId : input.dnsIntegrationId,
    originLock: input.originLock ?? current.originLock,
    provisionDns: input.provisionDns ?? current.provisionDns,
    proxied: input.proxied ?? current.proxied,
  };
  const { dnsIntegrationId } = next;
  if (dnsIntegrationId === null && Str.startsWith("*.")(hostname)) {
    return yield* invalid(
      hostname,
      "Wildcard domains require DNS-01 verification. Attach a DNS integration.",
    );
  }
  if (dnsIntegrationId !== null && dnsIntegrationId !== current.dnsIntegrationId) {
    yield* requireDnsIntegration(org, dnsIntegrationId, hostname);
  }
  if (next.provisionDns && dnsIntegrationId === null) {
    return yield* invalid(
      hostname,
      "alloco provisions DNS records through a DNS integration. Attach one.",
    );
  }
  if (next.proxied && !next.provisionDns) {
    return yield* invalid(
      hostname,
      "Proxying applies to the records alloco provisions. Turn provisioning on.",
    );
  }
  if (next.originLock && next.provisionDns && !next.proxied) {
    return yield* invalid(
      hostname,
      "Origin lock admits Cloudflare's edge alone, and the DNS-only records alloco would keep send visitors straight to this node: they would get 403. Turn proxying on, or origin lock off.",
    );
  }
  return next;
});

const refusePanel = Effect.fn("Domains.refusePanel")(function* (
  hostname: string,
  configured: ReadonlyArray<string>,
) {
  const { settings } = yield* GatewaySettings.read;
  const covers = (panel: string | null) =>
    panel === hostname || (panel !== null && `*.${Hostnames.parentOf(panel)}` === hostname);
  if ([settings.panelHostname, ...configured].some(covers)) {
    return yield* invalid(hostname, "This hostname is reserved for the alloco panel.");
  }
  const now = yield* Clock.currentTimeMillis;
  const former = settings.formerPanels.find((left) => left.until > now && covers(left.hostname));
  if (former !== undefined) {
    const day = DateTime.formatIsoDateUtc(DateTime.makeUnsafe(former.until));
    return yield* invalid(
      hostname,
      `The alloco panel was at ${former.hostname}, and browsers may still send their session there. It can be claimed after ${day}.`,
    );
  }
});

/** Names another project's domain only to who can see that project. */
const refuseTaken = Effect.fn("Domains.refuseTaken")(function* (
  { hostname, projectId }: Pick<Claim, "hostname" | "projectId">,
  sees: ReturnType<typeof callerReaches>,
) {
  const sql = yield* ReadSql;
  const own = yield* sql`
    SELECT d.id FROM domain_claim d
    JOIN unit_port p ON p.id = d.port_id
    JOIN unit u ON u.id = p.unit_id
    WHERE u.project_id = ${projectId} AND d.hostname = ${hostname}
  `;
  if (own.length > 0) return yield* taken(`${hostname} is already claimed in this project.`);
  const [found] = yield* overlapping({ hostname, projectId }, "held");
  if (found === undefined) return;
  if (found.hostname === hostname) {
    return yield* taken(`${hostname} is already claimed on this node.`);
  }
  const held = (yield* sees(Access.projectScope(found.projectId)))
    ? `${found.hostname} in another project`
    : "a domain held elsewhere on this node";
  return yield* taken(`${hostname} overlaps ${held}. Choose a different domain.`);
});

/** A `direct` domain is only ever proven by Cloudflare, so a zone another organisation proved wins. */
export const provenElsewhere = (claim: Pick<Claim, "orgId" | "hostname">) =>
  Effect.map(factsOf(claim), ({ foreign }) =>
    foreign === null
      ? null
      : `${foreign} No other organisation holds a TCP or UDP port's domain in it; a node admin can revoke the proven zone.`,
  );

export const checkClaim = Effect.fn("Domains.checkClaim")(function* (
  place: Pick<Claim, "orgId" | "projectId">,
  port: Catalog.UnitPort,
  input: Gateway.DomainClaim,
  configured: ReadonlyArray<string>,
  sees: ReturnType<typeof callerReaches>,
) {
  const checked = Hostnames.check(input.hostname);
  if ("problem" in checked) return yield* invalid(input.hostname, checked.problem);
  const { hostname, wildcard } = checked;
  yield* refusePanel(hostname, configured);
  yield* refuseTaken({ hostname, projectId: place.projectId }, sees);
  if (port.http) {
    if (port.protocol !== "tcp") {
      return yield* invalid(hostname, "Domains route to a TCP port marked as HTTP.");
    }
    if (!Gateway.fitsVerification(hostname)) {
      return yield* invalid(
        hostname,
        `The hostname is too long to verify: its DNS records' names would exceed ${Gateway.MAX_HOSTNAME_LENGTH} characters.`,
      );
    }
    const flags = yield* checkFlags(place.orgId, hostname, NO_FLAGS, input);
    const routing = yield* DomainRoutes.check(place.orgId, hostname, DomainRoutes.PROXIED, input);
    return { hostname, flags, routing };
  }
  yield* refuseHttpOnly(hostname, input);
  if (wildcard) {
    return yield* invalid(hostname, "A TCP or UDP port's domain is one exact hostname.");
  }
  if (port.hostPort === null) {
    return yield* invalid(hostname, "Publish the port on a host port first.");
  }
  const { dnsIntegrationId = null } = input;
  if (dnsIntegrationId === null) {
    return yield* invalid(
      hostname,
      "alloco keeps a TCP or UDP port's A/AAAA records through a Cloudflare integration. Attach one.",
    );
  }
  yield* requireDnsIntegration(place.orgId, dnsIntegrationId, hostname);
  const proven = yield* provenElsewhere({ orgId: place.orgId, hostname });
  if (proven !== null) return yield* taken(proven);
  return { hostname, flags: { ...NO_FLAGS, dnsIntegrationId, provisionDns: true }, routing: null };
});
