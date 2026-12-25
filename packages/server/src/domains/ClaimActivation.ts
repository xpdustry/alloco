import { Access, DnsWarnings, Gateway, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import * as Rows from "#store/Rows.ts";
import { NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { overlapping, fencedOverlap } from "./ClaimRules.ts";
import { type AddressAnswer } from "./DnsCheck.ts";
import * as DomainProof from "./DomainProof.ts";
import { type HttpRow, selectHttpRows, waitingClaimsGone } from "./DomainRows.ts";
import * as DomainSettings from "./DomainSettings.ts";
import * as GatewaySettings from "./GatewaySettings.ts";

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

export const contextOf = Effect.fn("Domains.contextOf")(function* (
  id: Ids.DomainClaimId,
  now: number,
) {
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

export type Checked = Effect.Success<ReturnType<typeof contextOf>>;

/**
 * What a proof search came to: the proof, the zone it showed the organisation to hold, what it
 * asked, and the integration Cloudflare answered through when the proof is its answer.
 */
export interface Evidence {
  readonly proof: DomainProof.Proof | null;
  readonly witnessed: string | null;
  readonly checks: ReadonlyArray<Gateway.DomainCheck>;
  readonly through: DomainProof.CloudflareZone | null;
}

export interface Findings extends Evidence {
  readonly answer: AddressAnswer;
  readonly address: Gateway.DomainCheck;
}

export const NO_EVIDENCE: Evidence = { proof: null, witnessed: null, checks: [], through: null };

/** Whether `now` is the claim `then` was: the same name on the same port, its organisation's still. */
const sameClaim = (then: HttpRow, now: HttpRow) =>
  now.hostname === then.hostname &&
  now.port_id === then.port_id &&
  now.project_id === then.project_id &&
  now.organisation_id === then.organisation_id &&
  now.verification_token === then.verification_token;

/** Returns true if the claim, stored DNS proof, or Cloudflare integration changed since `checked` was read. */
export const movedSince = Effect.fn("Domains.movedSince")(function* (
  checked: Checked,
  seen: Evidence,
) {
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
export const blockerOf = Effect.fn("Domains.blockerOf")(function* (row: HttpRow) {
  if ((yield* overlapping(row.hostname, row.project_id, true)).length > 0) return "taken" as const;
  return (yield* fencedOverlap(row.hostname)).length > 0 ? ("releasing" as const) : null;
});

/** Deletes the claims of other projects that only wait for a name `hostname` overlaps, returning their deletion events. */
export const supersede = Effect.fn("Domains.supersede")(function* (
  hostname: string,
  project: Ids.ProjectId,
  now: number,
) {
  const sql = yield* WriteSql;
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
export const activateRow = Effect.fn("Domains.activateRow")(function* (
  row: HttpRow,
  proof: DomainProof.Proof,
  by: Access.Actor | null,
  lastCheck: string | null,
  pointing: boolean,
  now: number,
) {
  const sql = yield* WriteSql;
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
export const approvedHistory = (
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

export const pointedLast = (row: HttpRow) =>
  row.last_check?.checks.some((check) => check.check === "address" && check.status === "ok") ===
  true;

/**
 * Verifies and serves a claim just made, whatever its DNS says, when its organisation's approved
 * domains cover it and nothing else stands in its way; returns the events of what it did.
 */
export const approveAtClaim = Effect.fn("Domains.approveAtClaim")(function* (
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
