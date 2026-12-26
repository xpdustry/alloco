import { Access, Gateway, Ids, type Events } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type * as Policy from "#access/AccessPolicy.ts";
import { Authorizer } from "#access/Authorizer.ts";
import { type Principal, actorKey } from "#access/PrincipalLoader.ts";
import { primaryDomain } from "#catalog/BuiltinVariables.ts";
import { unitIn, fetchUnit } from "#catalog/UnitRows.ts";
import { callerReaches } from "#catalog/UnitService.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { NotFound, Conflict, Invalid } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { approveAtClaim } from "./ClaimActivation.ts";
import {
  findPort,
  flagsAfter,
  checkIntegrationChange,
  checkProvisioning,
  writeFlags,
  type ClaimRules,
} from "./ClaimRules.ts";
import type { CheckedMove, DirectDomains } from "./DirectDomains.ts";
import { DnsRecords } from "./DnsRecords.ts";
import * as DomainProof from "./DomainProof.ts";
import type { DomainReads } from "./DomainReads.ts";
import * as DomainRoutes from "./DomainRoutes.ts";
import { invalid, primaryChange, domainChanged, primaryEvents } from "./DomainRows.ts";
import type { Domains } from "./DomainService.ts";
import type { PrimaryDomains } from "./PrimaryDomain.ts";
import { RouteSignal } from "./RouteSignal.ts";

export type ClaimFailure = Conflict | NotFound | Invalid;

type Shape = Domains["Service"];

interface DomainClaimsDependencies {
  readonly checkHttpClaim: ClaimRules["checkHttpClaim"];
  readonly checkDirectClaim: ClaimRules["checkDirectClaim"];
  readonly fetchDomain: DomainReads["fetchDomain"];
  readonly checkSoon: (id: Ids.DomainClaimId) => Effect.Effect<void>;
  readonly checkDirect: DirectDomains["checkDirect"];
  readonly checkMove: DirectDomains["checkMove"];
  readonly updateDirect: DirectDomains["updateDirect"];
  readonly makePrimary: PrimaryDomains["makePrimary"];
  readonly checkedAt: Map<Ids.DomainClaimId, number>;
}

export const makeDomainClaims = Effect.fnUntraced(function* ({
  checkHttpClaim,
  checkDirectClaim,
  fetchDomain,
  checkSoon,
  checkDirect,
  checkMove,
  updateDirect,
  makePrimary,
  checkedAt,
}: DomainClaimsDependencies) {
  const readDb = yield* ReadDb;
  const authorizer = yield* Authorizer;
  const routeSignal = yield* RouteSignal;
  const dnsRecords = yield* DnsRecords;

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

  const update: Shape["update"] = Effect.fn("Domains.checkedUpdate")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
    input: Gateway.DomainUpdate,
  ) {
    const additionalChecks = yield* routeChecks(input);
    const checked = yield* checkMove(principal, unit, id, input);
    return yield* updated(principal, unit, id, input, additionalChecks, checked);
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

  const release: Shape["release"] = (principal, unit, id) =>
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

  return { claim, update, release };
});
