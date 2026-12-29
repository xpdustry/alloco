import { Access, DnsWarnings, Gateway, Ids } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import { Authorizer } from "#access/Authorizer.ts";
import { KeyRing } from "#store/KeyRing.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { provenElsewhere } from "./ClaimRules.ts";
import { CloudflareDns } from "./CloudflareDns.ts";
import { type AddressAnswer, DnsCheck, type TxtAnswer } from "./DnsCheck.ts";
import { DnsRecords } from "./DnsRecords.ts";
import * as Diagnostics from "./DomainDiagnostics.ts";
import * as DomainProof from "./DomainProof.ts";
import {
  type DirectClaim,
  domainChanged,
  fetchClaim,
  type HttpClaim,
  LastCheckJson,
  verificationOf,
  zoneTokenOf,
} from "./DomainRows.ts";
import * as DomainSettings from "./DomainSettings.ts";
import * as GatewaySettings from "./GatewaySettings.ts";
import { NodeIdentity } from "./NodeIdentity.ts";
import { RouteSignal } from "./RouteSignal.ts";

/** One lookup that is slow fails alone, and what the others found stands. */
const LOOKUP_TIMEOUT = Duration.seconds(8);
const SERVED_CHECK_EVERY = Duration.minutes(15);

const NO_ANSWER = `no answer in ${Duration.format(LOOKUP_TIMEOUT)}`;

const IdRow = Schema.Struct({ id: Ids.DomainClaimId });

const encodeLastCheck = Schema.encodeEffect(LastCheckJson);

/** What a search for a claim's proof came to. */
interface Evidence {
  readonly proof: DomainProof.Proof | null;
  /** The integration that Cloudflare answered through, when its answer is the proof. */
  readonly through: DomainProof.CloudflareZone | null;
  /** The zone that a TXT record at its apex shows to be the organisation's. */
  readonly witnessed: string | null;
  readonly checks: ReadonlyArray<Gateway.DomainCheck>;
}

const NOTHING: Evidence = { proof: null, through: null, witnessed: null, checks: [] };

export const makeDomainChecks = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const cloudflareDns = yield* CloudflareDns;
  const dns = yield* DnsCheck;
  const dnsRecords = yield* DnsRecords;
  const { addresses } = yield* NodeIdentity;
  const readDb = yield* ReadDb;
  const routeSignal = yield* RouteSignal;
  const secrets = yield* Secrets;
  const keys = yield* Spans.services<KeyRing>();

  /** What Cloudflare calls the integration's zone. Anyone can add any zone; only its owner makes it active. */
  const askCloudflare = ({ zone, credential }: DomainProof.CloudflareZone) =>
    secrets.decryptVersion(credential).pipe(
      Effect.flatMap((token) => cloudflareDns.readZone(token, zone)),
      Effect.match({
        onSuccess: ({ status }): Diagnostics.CloudflareSeen => ({ status }),
        onFailure: (error) =>
          error._tag === "CloudflareDnsError"
            ? { error: error.detail, absent: error.status === 404 }
            : { error: "the integration's token cannot be read", absent: false },
      }),
      Effect.timeoutOrElse({
        duration: LOOKUP_TIMEOUT,
        orElse: () => Effect.succeed({ error: NO_ANSWER, absent: false }),
      }),
    );

  const throughCloudflare = Effect.fn("Domains.throughCloudflare")(function* (
    zones: ReadonlyArray<DomainProof.CloudflareZone>,
  ) {
    const asked = yield* Effect.forEach(
      Arr.take(zones, 2),
      (through) =>
        Effect.map(askCloudflare(through), (seen) => ({
          through,
          check: Diagnostics.cloudflareCheck(through.zone, seen),
        })),
      { concurrency: 2 },
    );
    const checks = Arr.map(asked, ({ check }) => check);
    const active = asked.find(({ check }) => check.status === "ok");
    if (active === undefined) return { ...NOTHING, checks };
    const { through } = active;
    const proof = { method: "cloudflare", zone: through.zone } as const;
    return { ...NOTHING, proof, through, checks };
  });

  const throughTxt = Effect.fn("Domains.throughTxt")(function* (
    claim: HttpClaim,
    zone: string | null,
    resolvers: ReadonlyArray<string>,
  ) {
    const token = yield* Effect.provideContext(zoneTokenOf(claim.orgId), keys);
    const own = verificationOf(claim.hostname, claim.token);
    const apex = zone === null ? null : verificationOf(zone, token);
    const ask = (check: "txt" | "zone_txt", { name, value }: Gateway.DnsTxtRecord) =>
      dns.txt(name, resolvers).pipe(
        Effect.timeoutOrElse({
          duration: LOOKUP_TIMEOUT,
          orElse: () =>
            Effect.succeed<TxtAnswer>({ name, resolver: null, error: NO_ANSWER, values: [] }),
        }),
        Effect.map((answer) => Diagnostics.txtCheck(check, answer, value)),
      );
    const [txt, zoneTxt] = yield* Effect.all(
      [ask("txt", own), apex === null ? Effect.succeed(null) : ask("zone_txt", apex)],
      { concurrency: 2 },
    );
    const proven = txt.status === "ok";
    const zoneProven = zoneTxt?.status === "ok";
    const evidence: Evidence = {
      proof: proven ? { method: "txt", zone: null } : zoneProven ? { method: "zone", zone } : null,
      through: null,
      witnessed: zoneProven || (proven && apex?.name === own.name) ? zone : null,
      checks: zoneTxt === null ? [txt] : [txt, zoneTxt],
    };
    return evidence;
  });

  const contextOf = Effect.fn("Domains.contextOf")(function* (id: Ids.DomainClaimId) {
    const claim = yield* fetchClaim({ id });
    const { settings } = yield* GatewaySettings.read;
    return {
      claim,
      facts: yield* DomainProof.factsOf(claim),
      resolvers: (yield* DomainSettings.read).dnsResolvers,
      cloudflare: settings.cloudflare?.ranges ?? [],
    };
  });
  type Context = Effect.Success<ReturnType<typeof contextOf>>;

  const findEvidence = Effect.fn("Domains.findEvidence")(function* (
    claim: HttpClaim,
    { facts, resolvers }: Context,
  ) {
    if (claim.acmeState === "active" || facts.standing !== null) return NOTHING;
    const held = yield* throughCloudflare(facts.cloudflare);
    if (held.proof !== null) return held;
    const published = yield* throughTxt(claim, facts.zone, resolvers);
    return { ...published, checks: [...held.checks, ...published.checks] };
  });

  const findAddresses = (hostname: string, { resolvers, cloudflare }: Context) => {
    const name = Gateway.probeName(hostname);
    return dns.addresses(name, resolvers, cloudflare).pipe(
      Effect.timeoutOrElse({
        duration: LOOKUP_TIMEOUT,
        orElse: () =>
          Effect.succeed<AddressAnswer>({ name, resolver: null, error: NO_ANSWER, records: [] }),
      }),
    );
  };

  const recordZone = Effect.fn("Domains.recordZone")(function* (
    actor: Parameters<typeof DomainProof.file>[0],
    { orgId, hostname }: HttpClaim,
    zone: string | null,
    now: number,
  ) {
    if (zone === null) return [];
    const sql = yield* WriteSql;
    const recorded = yield* sql`
      INSERT INTO domain_zone (zone, organisation_id, verified_at) VALUES (${zone}, ${orgId}, ${now})
      ON CONFLICT (zone) DO NOTHING RETURNING zone
    `;
    if (recorded.length === 0) return [];
    const detail = { zone, hostname };
    return [
      yield* DomainProof.file(actor, Access.orgScope(orgId), "domain.zone.proven", detail, now),
    ];
  });

  /** Whether the claim can be served now, and by what: what a check found may no longer stand. */
  const verdictOf = Effect.fn("Domains.verdictOf")(function* (
    claim: HttpClaim,
    facts: Context["facts"],
    { proof: found, through }: Evidence,
    pointing: boolean,
  ) {
    const stands = through === null || facts.cloudflare.some((zone) => Equal.equals(zone, through));
    const proof = facts.standing ?? (stands ? found : null);
    if (!stands) return { proof, held: "moved" as const, serves: false };
    if (claim.acmeState === "active" || proof === null || !(pointing || facts.approved)) {
      return { proof, held: null, serves: false };
    }
    const held = yield* DomainProof.blockerOf(claim);
    return { proof, held, serves: held === null };
  });

  /** Keeps what a check found, and says whether that is news. */
  const recordCheck = Effect.fn("Domains.recordCheck")(function* (
    claim: HttpClaim,
    lastCheck: Gateway.DomainLastCheck,
    now: number,
  ) {
    const sql = yield* WriteSql;
    const json = yield* Effect.orDie(encodeLastCheck(lastCheck));
    yield* sql`UPDATE domain_claim SET last_check_json = ${json} WHERE id = ${claim.id}`;
    const { checkedAt } = lastCheck;
    const same = Equal.equals({ ...claim.lastCheck, checkedAt }, lastCheck);
    const address = lastCheck.checks.find(({ check }) => check === "address")?.status;
    const { dnsLostDetail: before } = claim;
    // A resolver that could not be asked says nothing of where the name points.
    const unsure = address === "lookup_failed" || before === DnsWarnings.NOT_POINTING;
    const warning = address === "ok" ? null : unsure ? before : DnsWarnings.MOVED;
    if (claim.acmeState !== "active" || warning === before) return !same;
    yield* sql`
      UPDATE domain_claim
      SET dns_lost_at = ${warning === null ? null : now}, dns_lost_detail = ${warning},
        updated_at = ${now}
      WHERE id = ${claim.id}
    `;
    return true;
  });

  const checkHttp = Effect.fn("Domains.checkHttp")(function* (claim: HttpClaim, before: Context) {
    const [answer, evidence] = yield* Effect.all(
      [findAddresses(claim.hostname, before), findEvidence(claim, before)],
      { concurrency: 2 },
    );
    const address = Diagnostics.addressCheck(answer, addresses, before.cloudflare);
    const pointing = address.status === "ok";
    return yield* authorizer.runSystem(
      "domain DNS checked",
      "network.write",
      { scope: Access.unitScope(claim.unitId) },
      Effect.fn("Domains.checkHttpCommit")(function* ({ actor }) {
        const checkedAt = yield* DateTime.now;
        const now = DateTime.toEpochMillis(checkedAt);
        const { claim: current, facts } = yield* contextOf(claim.id);
        if (current.kind !== "http" || current.acmeState !== claim.acmeState) {
          return { result: current };
        }
        const { proof, held, serves } = yield* verdictOf(current, facts, evidence, pointing);
        const lastCheck: Gateway.DomainLastCheck = {
          checkedAt,
          summary: Diagnostics.summarize({
            active: serves || current.acmeState === "active",
            address,
            proofs: evidence.checks,
            method: proof?.method ?? current.method,
            foreign: facts.foreign,
            held,
          }),
          checks: [address, ...evidence.checks],
          warnings: Diagnostics.originLockWarnings(current.originLock, answer),
        };
        const news = yield* recordCheck(current, lastCheck, now);
        if (!serves || proof === null) {
          const after = yield* fetchClaim({ id: claim.id });
          return { result: after, events: news ? [domainChanged(after, now)] : [] };
        }
        const dropped = yield* DomainProof.activate(current, proof, { by: null, pointing, now });
        const zone = yield* recordZone(actor, current, evidence.witnessed, now);
        const approved = yield* DomainProof.fileApproved(actor, current, proof, now);
        const after = yield* fetchClaim({ id: claim.id });
        return {
          result: after,
          events: [domainChanged(after, now), ...dropped, ...zone, ...approved],
          hotUpdates: [routeSignal.wake],
        };
      }),
    );
  });

  /** Why a TCP or UDP port's domain may not hold its hostname, if so. */
  const directProblem = Effect.fn("Domains.directProblem")(function* (
    claim: DirectClaim,
    zone: string,
    seen: Diagnostics.CloudflareSeen,
  ) {
    const unseen = Diagnostics.zoneProblem(zone, seen, "wait");
    if (unseen !== null) return { state: "failed", detail: unseen } as const;
    const proven = yield* provenElsewhere(claim);
    if (proven !== null) return { state: "conflict", detail: proven } as const;
    const [rival] = yield* DomainProof.overlapping(claim, "held");
    if (rival === undefined) return null;
    const detail = `Another project on this node already owns a hostname overlapping ${claim.hostname}.`;
    return { state: "conflict", detail } as const;
  });

  /** Lets a TCP or UDP port's domain hold its hostname once its zone is active, or says why not. */
  const checkDirect = Effect.fn("Domains.checkDirect")(function* (
    claim: DirectClaim,
    before: Context,
  ) {
    if (claim.held) return claim;
    const attached = ({ cloudflare }: Context["facts"]) =>
      cloudflare.find(({ id }) => id === claim.dnsIntegrationId);
    const through = attached(before.facts);
    const seen =
      through === undefined
        ? { error: "the integration does not have an API token", absent: false }
        : yield* askCloudflare(through);
    return yield* authorizer.runSystem(
      "direct domain Cloudflare zone check",
      "network.write",
      { scope: Access.unitScope(claim.unitId) },
      Effect.fn("Domains.checkDirectCommit")(function* () {
        const sql = yield* WriteSql;
        const now = yield* Clock.currentTimeMillis;
        const { claim: current, facts } = yield* contextOf(claim.id);
        const answered = attached(facts);
        const moved = !Equal.equals(answered, through);
        if (current.kind !== "direct" || current.held || moved) return { result: current };
        const problem = yield* directProblem(current, through?.zone ?? claim.hostname, seen);
        const holds = problem === null;
        // Records written while it waited stay as they are.
        const kept = current.dnsDetail === null ? current.dnsState : "pending";
        const { state: dnsState, detail } = problem ?? { state: kept, detail: null };
        const changed = detail !== current.dnsDetail || dnsState !== current.dnsState;
        if (!holds && !changed) return { result: current };
        yield* sql`
          UPDATE domain_claim
          SET held_at = ${holds ? now : null}, dns_state = ${dnsState}, dns_detail = ${detail},
            updated_at = ${now}
          WHERE id = ${claim.id}
        `;
        const dropped = holds ? yield* DomainProof.supersede(current, now) : [];
        const after = yield* fetchClaim({ id: claim.id });
        return {
          result: after,
          events: [...(changed ? [domainChanged(current, now)] : []), ...dropped],
          hotUpdates: holds ? [dnsRecords.wake, routeSignal.wake] : [],
        };
      }),
    );
  });

  /** Asks DNS and Cloudflare about a claim, and serves or holds it once it may be. */
  const check = Effect.fn("Domains.check")(function* (id: Ids.DomainClaimId) {
    const context = yield* readDb.read(contextOf(id));
    const { claim } = context;
    return claim.kind === "http"
      ? yield* checkHttp(claim, context)
      : yield* checkDirect(claim, context);
  });

  const checkAllIn = Effect.fn("Domains.checkAllIn")(function* (served: boolean) {
    const ids = yield* readDb.read(
      ReadSql.use((sql) =>
        sql`
          SELECT id FROM domain_claim
          WHERE (verified_at IS NOT NULL OR held_at IS NOT NULL) = ${served ? 1 : 0} ORDER BY id
        `.pipe(Rows.all(IdRow)),
      ),
    );
    const checked = yield* Effect.forEach(
      ids,
      ({ id }) =>
        check(id).pipe(
          Effect.catchTags({ NotFound: () => Effect.succeed(null) }),
          Spans.ownTrace("Domains.checkOne"),
        ),
      { concurrency: 4 },
    );
    return Arr.filter(checked, (claim) => claim?.kind === "http");
  });

  const checkServed = Effect.map(
    checkAllIn(true),
    (claims) => claims.filter(({ dnsLostAt }) => dnsLostAt !== null).length,
  );
  yield* checkServed.pipe(
    Effect.withSpan("Domains.checkServed", { root: true }),
    Effect.catchCause((cause) => Effect.logWarning("active domain DNS check failed", cause)),
    Effect.delay(SERVED_CHECK_EVERY),
    Loops.forever,
    Background.forkScoped,
  );

  const due = yield* Queue.unbounded<Ids.DomainClaimId>();
  yield* Queue.take(due).pipe(
    Effect.flatMap((id) => Effect.ignore(check(id))),
    Effect.withSpan("Domains.checkQueued", { root: true }),
    Loops.forever,
    Background.forkScoped,
  );

  return {
    check,
    checkSoon: (id: Ids.DomainClaimId) => Effect.asVoid(Queue.offer(due, id)),
    /** Checks every claim that waits, and answers how many are served now. */
    checkWaiting: Effect.map(
      checkAllIn(false),
      (claims) => claims.filter(({ acmeState }) => acmeState === "active").length,
    ),
    /** Checks every domain served, and answers how many no longer point here. */
    checkServed,
    askCloudflare,
  };
});
