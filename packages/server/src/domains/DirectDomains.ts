import { Gateway, Ids, Access } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { Authorizer } from "#access/Authorizer.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { supersede } from "./ClaimActivation.ts";
import {
  overlapping,
  provenElsewhere,
  refuseHttpOnly,
  requireDnsIntegration,
} from "./ClaimRules.ts";
import * as DomainDirect from "./DirectClaimRows.ts";
import { DnsRecords } from "./DnsRecords.ts";
import * as Diagnostics from "./DomainDiagnostics.ts";
import { budget, statusSaid, type DomainEvidence } from "./DomainEvidence.ts";
import * as DomainProof from "./DomainProof.ts";
import type { DomainReads } from "./DomainReads.ts";
import { invalid, domainChanged, primaryEvents } from "./DomainRows.ts";
import type { PrimaryDomains } from "./PrimaryDomain.ts";
import { RouteSignal } from "./RouteSignal.ts";

const NO_TOKEN: Diagnostics.CloudflareSeen = {
  error: "the integration does not have an API token",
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
    ? unheld(
        "conflict",
        `Another project on this node already owns a hostname overlapping ${claim.hostname}.`,
      )
    : null;
});

interface DirectDomainsDependencies {
  readonly makePrimary: PrimaryDomains["makePrimary"];
  readonly fetchDomain: DomainReads["fetchDomain"];
  readonly checkSoon: (id: Ids.DomainClaimId) => Effect.Effect<void>;
  readonly cloudflareSeen: DomainEvidence["cloudflareSeen"];
}

export const makeDirectDomains = Effect.fnUntraced(function* ({
  makePrimary,
  fetchDomain,
  checkSoon,
  cloudflareSeen,
}: DirectDomainsDependencies) {
  const dnsRecords = yield* DnsRecords;
  const readDb = yield* ReadDb;
  const authorizer = yield* Authorizer;
  const routeSignal = yield* RouteSignal;

  const updateDirect = Effect.fn("Domains.updateDirect")(function* (
    org: Ids.OrgId,
    current: Gateway.DirectDomain,
    input: Gateway.DomainUpdate,
  ) {
    const sql = yield* WriteSql;
    yield* refuseHttpOnly(current.hostname, input);
    if (input.dnsIntegrationId === null) {
      return yield* invalid(
        current.hostname,
        "A direct domain requires a Cloudflare integration. Release the domain instead.",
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
      hotUpdates: integration === undefined ? [] : [dnsRecords.wake, checkSoon(current.id)],
    };
  });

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
      "direct domain Cloudflare zone check",
      "network.write",
      { scope: Access.unitScope(claim.unit) },
      Effect.fn("Domains.checkDirectCommit")(function* () {
        const now = yield* Clock.currentTimeMillis;
        const found = yield* DomainDirect.find(id);
        if (Option.isNone(found)) return { result: null };
        const current = found.value;
        if (current.held) return { result: "held" as const };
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
        const sql = yield* WriteSql;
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

  return { checkDirect, updateDirect, retryDirect };
});

export type DirectDomains = Effect.Success<ReturnType<typeof makeDirectDomains>>;
