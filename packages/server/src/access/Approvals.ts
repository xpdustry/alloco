/**
 * Agent approval lifecycle inside a gated transaction: filing requests, matching one-hour session
 * allowances, and spending single-use approvals bound to exact call parameters and target versions.
 */
import { type Access, type Events, Ids } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { Conflict } from "#store/Errors.ts";
import type { KeyRing } from "#store/KeyRing.ts";
import * as Rows from "#store/Rows.ts";

import { ApprovalRejected, ApprovalRequired, Forbidden } from "./Errors.ts";
import type * as PrincipalLoader from "./PrincipalLoader.ts";
import type { ActionTargets } from "./Targets.ts";
import * as Versions from "./Versions.ts";

const DIGEST_DOMAIN = "gate-request";
const VERSIONS_DOMAIN = "gate-request-versions";
/** Lifetime for pending approval requests and for allowed requests awaiting retry. */
export const REQUEST_TTL_MS = 24 * 60 * 60 * 1000;

export interface Call<A extends Access.Action = Access.Action> {
  readonly loaded: PrincipalLoader.Loaded;
  readonly action: A;
  readonly targets: ActionTargets[A];
  readonly additionalChecks: ReadonlyArray<Access.Check>;
  readonly targetsJson: string;
  readonly constraintsJson: string;
  /**
   * Canonical JSON of action, targets, payload, and caller constraints (excluding derived
   * `additionalChecks`); secrets remain redacted until HMAC.
   */
  readonly canonical: Redacted.Redacted<string>;
  /** Target IDs from the call's checks whose row versions the approval pins. */
  readonly pinned: ReadonlyArray<string>;
  readonly approval: Ids.RequestId | undefined;
  readonly reason: string | undefined;
  readonly now: number;
}

const ApprovalRow = Schema.Struct({
  token_id: Ids.TokenId,
  person_id: Ids.PersonId,
  action: Schema.String,
  payload_digest: Schema.String,
  targets_json: Schema.String,
  constraints_json: Schema.String,
  named_versions: Schema.String,
  state: Schema.Literals(["asked", "allowed", "rejected", "expired"]),
  allowed_for: Schema.NullOr(Schema.Literals(["once", "session"])),
  expires_at: Schema.Int,
});
type ApprovalRow = typeof ApprovalRow.Type;

const unusable = (call: Call, reason: string) =>
  Forbidden.make({ action: call.action, reason, missing: [] });

export const ask = Effect.fn("Approvals.ask")(function* (keyRing: KeyRing["Service"], call: Call) {
  const token = call.loaded.actor;
  if (token.kind !== "token") {
    return yield* Effect.die("only a token asks its owner");
  }
  const requestId = yield* Ids.make("req");
  const digest = yield* keyRing.hmac(DIGEST_DOMAIN, call.canonical);
  const pins = yield* Versions.read(call.pinned);
  const versions = yield* keyRing.hmac(VERSIONS_DOMAIN, Redacted.make(pins));
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE approval_requests SET state = 'expired'
    WHERE token_id = ${token.tokenId} AND state = 'asked' AND expires_at <= ${call.now}
  `;
  yield* sql`
    INSERT INTO approval_requests
      (id, token_id, person_id, action, payload_digest, targets_json, constraints_json,
        named_versions, reason, state, created_at, expires_at)
    VALUES (${requestId}, ${token.tokenId}, ${token.personId}, ${call.action}, ${digest},
      ${call.targetsJson}, ${call.constraintsJson}, ${versions}, ${call.reason ?? null}, 'asked',
      ${call.now}, ${call.now + REQUEST_TTL_MS})
  `;
  const changed: Events.EventDraft = {
    type: "request.changed",
    at: DateTime.makeUnsafe(call.now),
    scope: `person:${token.personId}`,
    resourceId: requestId,
    revision: null,
    data: { state: "asked" },
  };
  return { requestId, changed };
});

export const allowanceFor = (call: Call) => {
  const actor = call.loaded.actor;
  return actor.kind !== "token"
    ? Effect.undefined
    : SqlClient.SqlClient.use(
        (sql) => sql`
          SELECT request_id FROM session_allowances
          WHERE token_id = ${actor.tokenId}
            AND person_id = ${actor.personId} AND action = ${call.action}
            AND targets_json = ${call.targetsJson} AND constraints_json = ${call.constraintsJson}
            AND expires_at > ${call.now}
          LIMIT 1
        `,
      ).pipe(
        Rows.oneOption(Schema.Struct({ request_id: Ids.RequestId })),
        Effect.map(Option.match({ onNone: () => undefined, onSome: (row) => row.request_id })),
      );
};

const covers = (keyRing: KeyRing["Service"], call: Call, request: ApprovalRow) => {
  const actor = call.loaded.actor;
  const same =
    actor.kind === "token" &&
    request.token_id === actor.tokenId &&
    request.person_id === actor.personId &&
    request.action === call.action &&
    request.targets_json === call.targetsJson &&
    request.constraints_json === call.constraintsJson;
  return same
    ? keyRing.hmacMatches(DIGEST_DOMAIN, call.canonical, request.payload_digest)
    : Effect.succeed(false);
};

const allowedOnce = (call: Call, requestId: Ids.RequestId, request: ApprovalRow) => {
  if (request.state === "rejected") return Effect.fail(ApprovalRejected.make({ requestId }));
  if (request.expires_at <= call.now || request.state === "expired") {
    return Effect.fail(unusable(call, "This approval expired."));
  }
  if (request.state === "asked") return Effect.fail(ApprovalRequired.make({ requestId }));
  return request.allowed_for === "session"
    ? Effect.fail(unusable(call, "This session allowance ended."))
    : Effect.void;
};

/**
 * Spends a single-use approval if it matches this call and no pinned target changed; fails with
 * `ApprovalRequired` if still pending or `Conflict` if stale.
 */
export const spend = Effect.fn("Approvals.spend")(function* (
  keyRing: KeyRing["Service"],
  call: Call,
  requestId: Ids.RequestId,
) {
  const sql = yield* SqlClient.SqlClient;
  const found = yield* sql`
    SELECT token_id, person_id, action, payload_digest, targets_json, constraints_json,
      named_versions, state, allowed_for, expires_at
    FROM approval_requests WHERE id = ${requestId}
  `.pipe(Rows.oneOption(ApprovalRow));
  const request = Option.getOrUndefined(found);
  if (request === undefined || !(yield* covers(keyRing, call, request))) {
    return yield* unusable(call, "This approval does not cover this call.");
  }
  yield* allowedOnce(call, requestId, request);
  const spent = yield* sql`
    UPDATE approval_requests SET consumed_at = ${call.now}
    WHERE id = ${requestId} AND consumed_at IS NULL
    RETURNING id
  `.pipe(Rows.ids);
  if (spent.length !== 1) {
    return yield* unusable(call, "This approval was already used.");
  }
  // Failing rolls back the consumed_at update so a stale approval remains unspent and keeps failing with Conflict.
  const pins = yield* Versions.read(call.pinned);
  const still = yield* keyRing.hmacMatches(
    VERSIONS_DOMAIN,
    Redacted.make(pins),
    request.named_versions,
  );
  if (!still) {
    return yield* Conflict.make({
      code: "approval_stale",
      detail:
        "The approved change is out of date. Retry without the approval to request a new one.",
    });
  }
});
