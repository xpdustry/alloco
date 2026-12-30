import { Access, Gateway, Ids } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Str from "effect/String";

import { Authorizer } from "#access/Authorizer.ts";
import type { Actor, Principal } from "#access/PrincipalLoader.ts";
import { primaryDomain } from "#catalog/BuiltinVariables.ts";
import { fetchUnit, networksIn, selectPorts, unitIn } from "#catalog/UnitRows.ts";
import { callerReaches } from "#catalog/Units.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import {
  checkClaim,
  checkFlags,
  type Flags,
  refuseHttpOnly,
  requireDnsIntegration,
} from "./ClaimRules.ts";
import { DnsRecords } from "./DnsRecords.ts";
import { makeDomainAdmin } from "./DomainAdmin.ts";
import { makeDomainChecks } from "./DomainChecks.ts";
import * as Diagnostics from "./DomainDiagnostics.ts";
import * as DomainProof from "./DomainProof.ts";
import * as DomainRoutes from "./DomainRoutes.ts";
import {
  type Claim,
  domainChanged,
  fetchClaim,
  fetchDomain,
  type HttpClaim,
  invalid,
  primaryMoved,
  type Reads,
  selectClaims,
  toDomain,
} from "./DomainRows.ts";
import * as Hostnames from "./Hostnames.ts";
import { RouteSignal } from "./RouteSignal.ts";

export interface Options {
  /** Hostnames the panel answers at besides the one set on the node, from `ALLOCO_ORIGINS`. */
  readonly panelHostnames?: ReadonlyArray<string>;
}

/** What `ALLOCO_DOMAIN` was and is: a server only reads it when it starts. */
const primaryChange = (before: string | null, after: string | null) => ({
  before,
  after,
  changed: before !== after,
});

const fileRouting = (actor: Actor, claim: Claim, routing: DomainRoutes.Routing, now: number) =>
  DomainProof.file(
    actor,
    Access.unitScope(claim.unitId),
    "domain.routing.changed",
    { domainId: claim.id, hostname: claim.hostname, ...DomainRoutes.detailOf(routing) },
    now,
  );

const flagsOf = ({ dnsIntegrationId, originLock, provisionDns, proxied }: Flags): Flags => ({
  dnsIntegrationId,
  originLock,
  provisionDns,
  proxied,
});

/** Stores the flags, and says whether they changed. What changes the records starts them over. */
const writeFlags = Effect.fn("Domains.writeFlags")(function* (
  claim: HttpClaim,
  next: Flags,
  rerouted: boolean,
  now: number,
) {
  const sql = yield* WriteSql;
  const attached = claim.dnsIntegrationId !== next.dnsIntegrationId;
  const records =
    claim.provisionDns !== next.provisionDns ||
    claim.proxied !== next.proxied ||
    (next.provisionDns && attached);
  const routed = rerouted || attached || claim.originLock !== next.originLock;
  if (!records && !routed) return false;
  yield* sql`
    UPDATE domain_claim
    SET dns_integration_id = ${next.dnsIntegrationId}, origin_lock = ${Number(next.originLock)},
      dns_provision = ${Number(next.provisionDns)}, dns_proxied = ${Number(next.proxied)},
      dns_state = ${records ? (next.provisionDns ? "pending" : null) : claim.dnsState},
      dns_detail = ${records ? null : claim.dnsDetail},
      route_revision = route_revision + ${Number(routed)}, updated_at = ${now}
    WHERE id = ${claim.id}
  `;
  return true;
});

/** Makes `claim` its unit's primary domain, and returns the one that was. */
const makePrimary = Effect.fn("Domains.makePrimary")(function* (claim: Claim, now: number) {
  if (Str.startsWith("*.")(claim.hostname)) {
    return yield* invalid(
      claim.hostname,
      "Choose an exact hostname. A wildcard cannot supply ALLOCO_URL.",
    );
  }
  const sql = yield* WriteSql;
  if (claim.primary && claim.chosen) return [];
  const before = yield* selectClaims({ units: [claim.unitId] });
  yield* sql`
    UPDATE domain_claim SET primary_at = NULL
    WHERE port_id IN (SELECT id FROM unit_port WHERE unit_id = ${claim.unitId})
  `;
  yield* sql`
    UPDATE domain_claim SET primary_at = ${now}, updated_at = ${now} WHERE id = ${claim.id}
  `;
  return Arr.filter(before, ({ id, primary }) => primary && id !== claim.id);
});

const make = Effect.fn("Domains.make")(function* (options: Options) {
  const authorizer = yield* Authorizer;
  const dnsRecords = yield* DnsRecords;
  const readDb = yield* ReadDb;
  const routeSignal = yield* RouteSignal;
  const reading = yield* Spans.services<Reads>();
  const { check, checkSoon, checkWaiting, checkServed, askCloudflare } = yield* makeDomainChecks;
  const admin = yield* makeDomainAdmin(checkSoon);

  const configured = Arr.flatMap(options.panelHostnames ?? [], (input) => {
    const checked = Hostnames.check(input);
    return "problem" in checked ? [] : [checked.hostname];
  });

  const domainAt = (unit: Ids.UnitId, id: Ids.DomainClaimId) =>
    readDb.read(Effect.provideContext(fetchDomain({ units: [unit], id }), reading));

  const claim = Effect.fn("Domains.claim")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    input: Gateway.DomainClaim,
  ) {
    const additionalChecks = yield* readDb.read(DomainRoutes.checksFor(input.routes));
    const { id, primary, kind } = yield* authorizer.run(
      principal,
      "network.write",
      { scope: Access.unitScope(unit) },
      Effect.fn("Domains.claimCommit")(function* ({ actor, targets }) {
        const sql = yield* WriteSql;
        const target = yield* unitIn(targets.scope);
        const { organisationId: orgId, unit: owner } = yield* fetchUnit(target);
        const port = (yield* selectPorts([target])).find((each) => each.id === input.portId);
        if (port === undefined) return yield* NotFound.make({ resource: input.portId });
        const { hostname, flags, routing } = yield* checkClaim(
          { orgId, projectId: owner.projectId },
          port,
          input,
          configured,
          callerReaches(principal),
        );
        const before = yield* primaryDomain(target);
        const id = yield* Ids.make("dom");
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          INSERT INTO domain_claim
            (id, port_id, kind, hostname, verification_token, acme_state, dns_integration_id,
              origin_lock, dns_provision, dns_proxied, dns_state, created_at, updated_at)
          VALUES (${id}, ${port.id}, ${port.http ? "http" : "direct"}, ${hostname},
            ${port.http ? Crypto.randomHex(16) : null}, ${port.http ? "waiting_for_dns" : null},
            ${flags.dnsIntegrationId}, ${Number(flags.originLock)}, ${Number(flags.provisionDns)},
            ${Number(flags.proxied)}, ${flags.provisionDns ? "pending" : null}, ${now}, ${now})
        `;
        const made = yield* fetchClaim({ id });
        const events = [];
        if (made.kind === "http" && routing !== null) {
          if (DomainRoutes.moved(DomainRoutes.PROXIED, routing)) {
            yield* DomainRoutes.write(id, routing);
            const audited = yield* fileRouting(actor, made, routing, now);
            events.push(audited);
          }
          const { standing, approved } = yield* DomainProof.factsOf(made);
          if (standing !== null && approved && (yield* DomainProof.blockerOf(made)) === null) {
            const served = { by: null, pointing: false, now };
            const dropped = yield* DomainProof.activate(made, standing, served);
            const verified = yield* DomainProof.fileApproved(actor, made, standing, now);
            events.push(...dropped, ...verified);
          }
        }
        const after = yield* primaryDomain(target);
        const primary = primaryChange(before, after);
        const stored = yield* fetchClaim({ id });
        return {
          result: { id, primary, kind: made.kind },
          events: [
            domainChanged(stored, now),
            ...(primary.changed ? [primaryMoved(target, now)] : []),
            ...events,
          ],
          hotUpdates: [routeSignal.wake, dnsRecords.wake, ...(port.http ? [checkSoon(id)] : [])],
        };
      }),
      { additionalChecks },
    );
    if (kind === "direct") {
      yield* check(id).pipe(
        Effect.catchCause((cause) => Effect.logWarning("direct domain zone check failed", cause)),
      );
    }
    return { domain: yield* domainAt(unit, id), primary };
  });

  /**
   * The zone a domain that holds its hostname moves to, once Cloudflare says it is active: its
   * records would otherwise go where nobody is sent. `null` when `input` moves no such domain.
   */
  const checkMove = Effect.fn("Domains.checkMove")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
    integration: Ids.IntegrationId | null,
  ) {
    if (integration === null) return null;
    yield* authorizer.authorize(principal, "network.write", { scope: Access.unitScope(unit) });
    const zone = yield* readDb.read(
      Effect.gen(function* () {
        const claim = yield* fetchClaim({ units: [unit], id });
        const { orgId, hostname } = claim;
        if (claim.kind !== "direct" || !claim.held || claim.dnsIntegrationId === integration) {
          return null;
        }
        yield* requireDnsIntegration(orgId, integration, hostname);
        const zones = yield* DomainProof.cloudflareZones(orgId, hostname);
        return zones.find((each) => each.id === integration) ?? null;
      }),
    );
    if (zone === null) return null;
    const seen = yield* askCloudflare(zone);
    const problem = Diagnostics.zoneProblem(zone.zone, seen, "move");
    return problem === null ? zone : yield* invalid(zone.zone, problem);
  });

  const update = Effect.fn("Domains.update")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
    input: Gateway.DomainUpdate,
  ) {
    const additionalChecks = yield* readDb.read(DomainRoutes.checksFor(input.routes));
    const active = yield* checkMove(principal, unit, id, input.dnsIntegrationId ?? null);
    yield* authorizer.run(
      principal,
      "network.write",
      { scope: Access.unitScope(unit) },
      Effect.fn("Domains.updateCommit")(function* ({ actor, targets }) {
        const sql = yield* WriteSql;
        const target = yield* unitIn(targets.scope);
        const claim = yield* fetchClaim({ units: [target], id });
        const { orgId, hostname } = claim;
        const now = yield* Clock.currentTimeMillis;
        const events = [];
        let changed = false;
        if (claim.kind === "http") {
          const flags = yield* checkFlags(orgId, hostname, flagsOf(claim), input);
          const routing = yield* DomainRoutes.check(orgId, hostname, claim, input);
          const rerouted = DomainRoutes.moved(claim, routing);
          if (rerouted) {
            yield* DomainRoutes.write(id, routing);
            const audited = yield* fileRouting(actor, claim, routing, now);
            events.push(audited);
          }
          changed = yield* writeFlags(claim, flags, rerouted, now);
        } else {
          yield* refuseHttpOnly(hostname, input);
          const { dnsIntegrationId } = input;
          if (dnsIntegrationId === null) {
            return yield* invalid(
              hostname,
              "A direct domain requires a Cloudflare integration. Release the domain instead.",
            );
          }
          if (dnsIntegrationId !== undefined && dnsIntegrationId !== claim.dnsIntegrationId) {
            yield* requireDnsIntegration(orgId, dnsIntegrationId, hostname);
            const zones = yield* DomainProof.cloudflareZones(orgId, hostname);
            const asked = zones.some(
              (zone) => zone.id === active?.id && zone.revision === active.revision,
            );
            if (claim.held && !asked) {
              return yield* Conflict.make({
                code: "stale_revision",
                detail:
                  "The domain or the integration changed while Cloudflare was asked about its zone. Try again.",
              });
            }
            yield* sql`
              UPDATE domain_claim
              SET dns_integration_id = ${dnsIntegrationId}, dns_state = 'pending',
                dns_detail = NULL, updated_at = ${now}
              WHERE id = ${id}
            `;
            changed = true;
          }
        }
        const demoted = input.primary === true ? yield* makePrimary(claim, now) : [];
        const after = yield* fetchClaim({ id });
        return {
          result: undefined,
          events: [
            ...Arr.map([after, ...demoted], (each) => domainChanged(each, now)),
            ...(demoted.length === 0 ? [] : [primaryMoved(claim.unitId, now)]),
            ...events,
          ],
          hotUpdates: changed ? [routeSignal.wake, dnsRecords.wake, checkSoon(id)] : [],
        };
      }),
      { additionalChecks },
    );
    return yield* domainAt(unit, id);
  });

  return {
    list: (principal: Principal, unit: Ids.UnitId) =>
      Effect.map(
        authorizer.read(
          principal,
          Effect.fnUntraced(function* (viewer) {
            yield* viewer.require("network.read", { scope: Access.unitScope(unit) });
            yield* fetchUnit(unit);
            const claims = yield* selectClaims({ units: [unit] });
            const value = yield* Effect.forEach(claims, toDomain, { concurrency: 1 }).pipe(
              Effect.provideContext(reading),
            );
            return { value, routedPortIds: yield* DomainRoutes.routedPortIds(unit) };
          }),
        ),
        ({ cursor, value }) => ({ cursor, ...value }),
      ),
    listIn: (principal: Principal, project: Ids.ProjectId) =>
      authorizer.read(
        principal,
        Effect.fnUntraced(function* (viewer) {
          yield* viewer.reached(Access.projectScope(project));
          const claims = yield* selectClaims({ units: yield* networksIn(viewer, [project]) });
          return yield* Effect.forEach(claims, toDomain, { concurrency: 1 }).pipe(
            Effect.provideContext(reading),
          );
        }),
      ),
    /** Claims a hostname. An approved one is served at once, any other once a check proves it. */
    claim,
    update,
    release: (principal: Principal, unit: Ids.UnitId, id: Ids.DomainClaimId) =>
      authorizer.run(
        principal,
        "network.write",
        { scope: Access.unitScope(unit) },
        Effect.fn("Domains.release")(function* ({ targets }) {
          const sql = yield* WriteSql;
          const target = yield* unitIn(targets.scope);
          yield* fetchUnit(target);
          const before = yield* primaryDomain(target);
          yield* sql`
            DELETE FROM domain_claim
            WHERE id = ${id} AND port_id IN (SELECT id FROM unit_port WHERE unit_id = ${target})
            RETURNING id
          `.pipe(Rows.orNotFound(id));
          const after = yield* primaryDomain(target);
          const primary = primaryChange(before, after);
          const now = yield* Clock.currentTimeMillis;
          return {
            result: primary,
            events: [
              resourceDeleted({ scope: Access.unitScope(target), resourceId: id, now }),
              ...(primary.changed ? [primaryMoved(target, now)] : []),
            ],
            hotUpdates: [routeSignal.wake, dnsRecords.wake],
          };
        }),
      ),
    /** Checks a domain now, and tries its records at Cloudflare again. */
    retry: Effect.fn("Domains.retry")(function* (
      principal: Principal,
      unit: Ids.UnitId,
      id: Ids.DomainClaimId,
    ) {
      const proof = yield* authorizer.authorize(principal, "network.write", {
        scope: Access.unitScope(unit),
      });
      const target = yield* unitIn(proof.targets.scope);
      const before = yield* domainAt(target, id);
      const checked = yield* check(id);
      const stuck =
        checked.kind === "direct" && checked.held && before.dns?.state === checked.dnsState;
      if (stuck && (checked.dnsState === "conflict" || checked.dnsState === "failed")) {
        yield* authorizer.record(
          proof,
          Effect.fn("Domains.retryRecords")(function* () {
            const sql = yield* WriteSql;
            const now = yield* Clock.currentTimeMillis;
            yield* sql`
              UPDATE domain_claim SET dns_state = 'pending', dns_detail = NULL, updated_at = ${now}
              WHERE id = ${id}
            `;
            return { result: undefined, events: [domainChanged(checked, now)] };
          }),
        );
      }
      yield* dnsRecords.wake;
      return yield* domainAt(target, id);
    }),
    /** Checks one claim, and answers where it stands. */
    checkDns: (id: Ids.DomainClaimId) =>
      Effect.map(check(id), (claim): Gateway.AcmeState =>
        claim.kind === "http" ? claim.acmeState : claim.held ? "active" : "waiting_for_dns",
      ),
    checkWaiting,
    checkServed,
    ...admin,
  };
});

export class Domains extends Context.Service<Domains, Effect.Success<ReturnType<typeof make>>>()(
  "alloco/domains/Domains",
) {}

export const layer = (options: Options = {}) => Layer.effect(Domains, make(options));
