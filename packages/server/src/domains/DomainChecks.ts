import { Access, DnsWarnings, Gateway, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { Authorizer } from "#access/Authorizer.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import {
  type Checked,
  type Findings,
  movedSince,
  blockerOf,
  activateRow,
  approvedHistory,
  contextOf,
} from "./ClaimActivation.ts";
import * as Diagnostics from "./DomainDiagnostics.ts";
import { type Within, statusSaid, budget, type DomainEvidence } from "./DomainEvidence.ts";
import * as DomainProof from "./DomainProof.ts";
import type { DomainReads } from "./DomainReads.ts";
import { encodeLastCheck, type HttpRow, domainChanged } from "./DomainRows.ts";
import type { Domains } from "./DomainService.ts";
import { RouteSignal } from "./RouteSignal.ts";

const EPOCH = DateTime.makeUnsafe(0);

type Shape = Domains["Service"];

interface DomainChecksDependencies {
  readonly fetchHttp: DomainReads["fetchHttp"];
  readonly cloudflareSeen: DomainEvidence["cloudflareSeen"];
  readonly inspect: DomainEvidence["inspect"];
  readonly checkedAt: Map<Ids.DomainClaimId, number>;
}

export const makeDomainChecks = Effect.fnUntraced(function* ({
  fetchHttp,
  cloudflareSeen,
  inspect,
  checkedAt,
}: DomainChecksDependencies) {
  const authorizer = yield* Authorizer;
  const routeSignal = yield* RouteSignal;
  const readDb = yield* ReadDb;

  /** When Cloudflare was last asked about each other organisation's zone: its token is not a claimant's to spend. */
  const rivalAskedAt = new Map<Ids.IntegrationId, number>();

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

  const checkDns: Shape["checkDns"] = (id) => check(id, false);

  return { check, checkDns };
});

export type DomainChecks = Effect.Success<ReturnType<typeof makeDomainChecks>>;
