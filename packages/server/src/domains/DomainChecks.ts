import { Access, DnsWarnings, Gateway, Ids } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Str from "effect/String";

import { Authorizer } from "#access/Authorizer.ts";
import { KeyRing } from "#store/KeyRing.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import {
  type Checked,
  type Evidence,
  type Findings,
  NO_EVIDENCE,
  activateRow,
  approvedHistory,
  blockerOf,
  contextOf,
  movedSince,
} from "./ClaimActivation.ts";
import { CloudflareDns } from "./CloudflareDns.ts";
import * as DomainDirect from "./DirectClaimRows.ts";
import { type AddressAnswer, type Session, type TxtAnswer, DnsCheck } from "./DnsCheck.ts";
import { verificationOf } from "./DnsRecords.ts";
import * as Diagnostics from "./DomainDiagnostics.ts";
import * as DomainProof from "./DomainProof.ts";
import {
  type DomainRow,
  type HttpRow,
  type Where,
  ClaimIdRow,
  directDomainOf,
  domainChanged,
  encodeLastCheck,
  httpDomainOf,
  selectHttpRows,
  selectRows,
} from "./DomainRows.ts";
import { GatewayCertificates } from "./GatewayCertificates.ts";
import { NodeIdentity } from "./NodeIdentity.ts";
import { RouteSignal } from "./RouteSignal.ts";

/** Bounds one domain check, so `retry` answers in time whatever DNS and Cloudflare do. */
const CHECK_TIMEOUT = Duration.seconds(20);

/** Bounds one lookup of a check: a slow one fails alone, and what the others found stands. */
const LOOKUP_TIMEOUT = Duration.seconds(8);

/** Bounds a lookup whose answer the check can conclude without. */
const OPTIONAL_TIMEOUT = Duration.seconds(3);

const CLOUDFLARE_TIMEOUT = Duration.seconds(6);

const SERVED_CHECK_EVERY = Duration.minutes(15);

const EPOCH = DateTime.makeUnsafe(0);

const TXT: DomainProof.Proof = { method: "txt", zone: null };

/**
 * Runs `lookup` for at most `share`, and gives what `late` makes of the reason when it has not
 * answered by then.
 */
export type Within = <A>(
  lookup: Effect.Effect<A>,
  share: Duration.Duration,
  late: (reason: string) => A,
) => Effect.Effect<A>;

export const budget = Effect.map(Clock.currentTimeMillis, (began): Within => {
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

/** The status to keep of a zone Cloudflare was asked about; `null` when it gave no answer. */
export const statusSaid = (seen: Diagnostics.CloudflareSeen) => {
  if ("status" in seen) return seen.status;
  return seen.absent ? DomainProof.UNSEEN : null;
};

export const makeDomainChecks = Effect.fnUntraced(function* () {
  const authorizer = yield* Authorizer;
  const routeSignal = yield* RouteSignal;
  const readDb = yield* ReadDb;
  const keyRing = yield* KeyRing;
  const certificates = yield* GatewayCertificates;
  const secrets = yield* Secrets;
  const cloudflareDns = yield* CloudflareDns;
  const identity = yield* NodeIdentity;
  const dns = yield* DnsCheck;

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

  /**
   * Asks DNS, and Cloudflare, what the claim needs known. A waiting claim's ownership is only sought
   * while unproven. Each question has its own time within the check's: one left unanswered is
   * recorded as such, and takes nothing from what the others found.
   */
  const inspect = Effect.fn("Domains.inspect")(function* (checked: Checked, within: Within) {
    const name = Gateway.probeName(checked.row.hostname);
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
    const findings: Findings = {
      ...evidence,
      answer,
      address: Diagnostics.addressCheck(answer, identity.addresses, checked.cloudflare),
    };
    return findings;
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
        const sql = yield* WriteSql;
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
        const sql = yield* WriteSql;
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

  /** Fetches each rival zone's Cloudflare status and keeps successful answers; failed lookups leave cached timestamps unchanged. */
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

  /**
   * Checks DNS and ownership for `id` and records what it found as `lastCheck`. Activates waiting
   * claims (deleting competing unverified claims); updates `dnsWarning` on active claims without
   * removing their route. A lookup that fails is part of what it found, never a failure of the check.
   */
  const checkDns = (id: Ids.DomainClaimId) => check(id, false);

  const checkAllIn = Effect.fn("Domains.checkAllIn")(function* (state: Gateway.AcmeState) {
    const ids = yield* readDb.read(
      ReadSql.use((sql) =>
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

  const startSweeps = Effect.fnUntraced(function* <E>(
    checkDirect: (id: Ids.DomainClaimId) => Effect.Effect<"held" | "waiting" | null, E>,
    due: Queue.Dequeue<Ids.DomainClaimId>,
  ) {
    /** Checks all `active` claims and returns how many carry a `dnsWarning`. */
    const checkServed = Effect.gen(function* () {
      yield* checkAllIn("active");
      return yield* readDb.read(
        ReadSql.use((sql) =>
          Rows.count(sql`
            SELECT count(*) AS count FROM domain_claim WHERE kind = 'http' AND dns_lost_at IS NOT NULL
          `),
        ),
      );
    });

    /**
     * Checks all `waiting_for_dns` claims, and every `direct` claim waiting for its zone, and returns
     * how many `http` claims transitioned to `active`.
     */
    const checkWaiting = Effect.gen(function* () {
      const states = yield* checkAllIn("waiting_for_dns");
      const direct = yield* readDb.read(DomainDirect.waiting);
      yield* Effect.forEach(direct, ({ id }) => checkDirect(id), {
        concurrency: 4,
        discard: true,
      });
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

    return { checkWaiting, checkServed };
  });

  return {
    checkedAt,
    selectDomains,
    fetchDomain,
    zoneTokenOf,
    fetchHttp,
    toHttp,
    cloudflareSeen,
    check,
    checkDns,
    startSweeps,
  };
});

export type DomainChecks = Effect.Success<ReturnType<typeof makeDomainChecks>>;
