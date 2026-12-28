import { Access, Gateway, Ids, type Events } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { resourceChanged, resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Str from "effect/String";

import type * as Policy from "#access/AccessPolicy.ts";
import { Authorizer } from "#access/Authorizer.ts";
import { type Principal, actorKey } from "#access/PrincipalLoader.ts";
import { primaryDomain } from "#catalog/BuiltinVariables.ts";
import { unitIn, fetchUnit } from "#catalog/UnitRows.ts";
import { callerReaches } from "#catalog/Units.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Conflict } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { approveAtClaim, supersede } from "./ClaimActivation.ts";
import {
  findPort,
  flagsAfter,
  checkIntegrationChange,
  checkProvisioning,
  overlapping,
  provenElsewhere,
  refuseHttpOnly,
  requireDnsIntegration,
  writeFlags,
  type ClaimRules,
} from "./ClaimRules.ts";
import * as DomainDirect from "./DirectClaimRows.ts";
import { DnsRecords } from "./DnsRecords.ts";
import { type DomainChecks, budget, statusSaid } from "./DomainChecks.ts";
import * as Diagnostics from "./DomainDiagnostics.ts";
import * as DomainProof from "./DomainProof.ts";
import * as DomainRoutes from "./DomainRoutes.ts";
import { invalid, primaryChange, domainChanged, primaryEvents, selectRows } from "./DomainRows.ts";
import { RouteSignal } from "./RouteSignal.ts";

const NO_TOKEN: Diagnostics.CloudflareSeen = {
  error: "the integration does not have an API token",
  absent: false,
};

/** The zone a domain moves to, which Cloudflare called active when `asked`. */
interface CheckedMove {
  readonly zone: DomainProof.CloudflareZone;
  readonly asked: number;
}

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

interface DomainClaimsDependencies {
  readonly rules: ClaimRules;
  readonly checks: DomainChecks;
  readonly checkSoon: (id: Ids.DomainClaimId) => Effect.Effect<void>;
}

export const makeDomainClaims = Effect.fnUntraced(function* ({
  rules: { checkHttpClaim, checkDirectClaim },
  checks: { fetchDomain, cloudflareSeen, checkedAt },
  checkSoon,
}: DomainClaimsDependencies) {
  const readDb = yield* ReadDb;
  const authorizer = yield* Authorizer;
  const routeSignal = yield* RouteSignal;
  const dnsRecords = yield* DnsRecords;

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
    const sql = yield* WriteSql;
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

  /**
   * The zone that a `direct` domain holding its hostname moves to, which Cloudflare says is active;
   * `null` when `input` moves no such domain. Its records would otherwise go to a zone that nobody
   * is sent to.
   */
  const checkMove = Effect.fn("Domains.checkMove")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
    input: Gateway.DomainUpdate,
  ) {
    const integration = input.dnsIntegrationId ?? null;
    if (integration === null) return null;
    const proof = yield* authorizer.authorize(principal, "network.write", {
      scope: Access.unitScope(unit),
    });
    const target = yield* unitIn(proof.targets.scope);
    const found = yield* readDb.read(DomainDirect.find(id));
    if (Option.isNone(found)) return null;
    const claim = found.value;
    if (claim.unit !== target || !claim.held || claim.integration === integration) return null;
    const zone = yield* readDb.read(
      Effect.andThen(
        requireDnsIntegration(claim.org, integration, claim.hostname, "direct"),
        DomainDirect.zoneOf(integration),
      ),
    );
    const within = yield* budget;
    const asked = yield* Clock.currentTimeMillis;
    const seen = yield* cloudflareSeen(zone, within);
    const refusal = Diagnostics.moveRefusal(zone.zone, seen);
    if (refusal !== null) return yield* invalid(claim.hostname, refusal);
    return { zone, asked } satisfies CheckedMove;
  });

  const updateDirect = Effect.fn("Domains.updateDirect")(function* (
    org: Ids.OrgId,
    current: Gateway.DirectDomain,
    input: Gateway.DomainUpdate,
    checked: CheckedMove | null,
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
      const claim = yield* DomainDirect.find(current.id);
      const zone = yield* DomainDirect.zoneOf(integration);
      if (Option.exists(claim, ({ held }) => held) && !sameZone(zone, checked?.zone ?? null)) {
        return yield* Conflict.make({
          code: "stale_revision",
          detail: `The domain or the integration changed while Cloudflare was asked about ${zone.zone}. Try again.`,
        });
      }
      if (checked !== null) {
        yield* DomainProof.recordZoneStatus(checked.zone, DomainProof.ACTIVE, checked.asked);
      }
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

  const routeChecks = (input: DomainRoutes.Requested) =>
    readDb.read(DomainRoutes.checksFor(input.routes));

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
        const sql = yield* WriteSql;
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

  /**
   * Claims a hostname on an HTTP port in `waiting_for_dns` state and queues an immediate DNS
   * verification check; a hostname the organisation's approved domains cover is verified and
   * served at once, unless another organisation's proof or another project's claim stands in its
   * way, or Cloudflare has yet to say whether it does. On any other port, claims a `direct` domain, asks Cloudflare at once
   * whether its integration's zone is active, and returns the domain as that left it: holding its
   * hostname with a DNS record pass queued, or waiting, its `dns` saying what for.
   */
  const claim = Effect.fn("Domains.claim")(function* (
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

  const updated = (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
    input: Gateway.DomainUpdate,
    additionalChecks: ReadonlyArray<Policy.Check>,
    checked: CheckedMove | null,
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
          return yield* updateDirect(located.organisationId, current, input, checked);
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

  const update = Effect.fn("Domains.checkedUpdate")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
    input: Gateway.DomainUpdate,
  ) {
    const additionalChecks = yield* routeChecks(input);
    const checked = yield* checkMove(principal, unit, id, input);
    return yield* updated(principal, unit, id, input, additionalChecks, checked);
  });

  const release = (principal: Principal, unit: Ids.UnitId, id: Ids.DomainClaimId) =>
    authorizer.run(
      principal,
      "network.write",
      { scope: Access.unitScope(unit) },
      Effect.fn("Domains.release")(function* (proof) {
        const sql = yield* WriteSql;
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

  return { claim, update, release, checkDirect, retryDirect };
});
