import { Access, type Events, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { SqlClient, type Statement } from "effect/sql";

import { NotFound, Conflict } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

import { REQUEST_TTL_MS } from "./Approvals.ts";
import {
  Authorizer,
  type ReadFailure,
  type RunFailure,
  type RunOptions,
  type Seen,
} from "./Authorizer.ts";
import * as Credentials from "./Credentials.ts";
import { type Forbidden, TokenCannotDecideRequest } from "./Errors.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";

interface Shape {
  /**
   * Mints an agent token within the caller's own grants; returns the plaintext secret once.
   * Tokens minting child tokens are denied (never asked) if they exceed their own grants.
   */
  readonly mint: (
    principal: PrincipalLoader.Principal,
    input: {
      readonly name: string;
      readonly grants: ReadonlyArray<Access.TokenGrant>;
      readonly expiresAt?: DateTime.Utc | undefined;
    },
    options?: RunOptions,
  ) => Effect.Effect<Access.AgentTokenCreated, RunFailure>;
  readonly list: (
    principal: PrincipalLoader.Principal,
  ) => Effect.Effect<Seen<ReadonlyArray<Access.AgentToken>>, ReadFailure<Forbidden | NotFound>>;
  /** Renames a live token or replaces its grants (person-only, subject to the grant ceiling). */
  readonly update: (
    principal: PrincipalLoader.Principal,
    token: Ids.TokenId,
    input: Access.TokenUpdate,
    options?: RunOptions,
  ) => Effect.Effect<Access.AgentToken, RunFailure<NotFound>>;
  readonly revoke: (
    principal: PrincipalLoader.Principal,
    token: Ids.TokenId,
    options?: RunOptions,
  ) => Effect.Effect<void, RunFailure<NotFound>>;
  /** Lists approval requests filed by the caller's tokens, newest first. */
  readonly requests: (
    principal: PrincipalLoader.Principal,
  ) => Effect.Effect<
    Seen<ReadonlyArray<Access.ApprovalRequest>>,
    ReadFailure<Forbidden | NotFound>
  >;
  /** Lists active one-hour session allowances for the caller's tokens. */
  readonly allowances: (
    principal: PrincipalLoader.Principal,
  ) => Effect.Effect<
    Seen<ReadonlyArray<Access.SessionAllowance>>,
    ReadFailure<Forbidden | NotFound>
  >;
  /**
   * Records the owner's decision on a pending approval request (tokens cannot decide requests).
   * Allowing extends `expires_at` by `REQUEST_TTL_MS` so the token has time to retry.
   */
  readonly decide: (
    principal: PrincipalLoader.Principal,
    request: Ids.RequestId,
    decision: Access.RequestDecision,
    options?: RunOptions,
  ) => Effect.Effect<
    Access.ApprovalRequest,
    RunFailure<Conflict | NotFound> | TokenCannotDecideRequest
  >;
}

export class Tokens extends Context.Service<Tokens, Shape>()("alloco/access/Tokens") {}

const ALLOWANCE_TTL_MS = 60 * 60 * 1000;

const Timestamp = Schema.NullOr(Schema.Int);
const TargetsJson = Schema.fromJsonString(Access.Targets);

const TokenRow = Schema.Struct({
  id: Ids.TokenId,
  person_id: Ids.PersonId,
  name: Schema.String,
  created_at: Schema.Int,
  last_used_at: Timestamp,
  expires_at: Timestamp,
  revoked_at: Timestamp,
});
const GrantRow = Schema.Struct({ token_id: Ids.TokenId, scope: Access.Scope, role_id: Ids.RoleId });
/** Decodes pinned constraints alongside secondary checks stored under `_checks`. */
const ChecksJson = Schema.fromJsonString(
  Schema.StructWithRest(
    Schema.Struct({ _checks: Access.Check.pipe(Schema.Array, Schema.optionalKey) }),
    [Schema.Record(Schema.String, Schema.Unknown)],
  ),
);
const isConstraint = Schema.is(Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]));

const constraintsOf = (pinned: typeof ChecksJson.Type) =>
  Record.filter(Record.remove(pinned, "_checks"), (value): value is string | number | boolean =>
    isConstraint(value),
  );
const RequestRow = Schema.Struct({
  id: Ids.RequestId,
  token_id: Ids.TokenId,
  token_name: Schema.String,
  action: Access.Action,
  targets_json: TargetsJson,
  constraints_json: ChecksJson,
  reason: Schema.NullOr(Schema.String),
  state: Schema.Literals(["asked", "allowed", "rejected", "expired"]),
  allowed_for: Schema.NullOr(Schema.Literals(["once", "session"])),
  created_at: Schema.Int,
  expires_at: Schema.Int,
  decided_at: Timestamp,
});
const AllowanceRow = Schema.Struct({
  id: Ids.AllowanceId,
  request_id: Ids.RequestId,
  token_id: Ids.TokenId,
  action: Access.Action,
  targets_json: TargetsJson,
  constraints_json: ChecksJson,
  created_at: Schema.Int,
  expires_at: Schema.Int,
});

const moment = (millis: number | null) => (millis === null ? null : DateTime.makeUnsafe(millis));

const fetchTokens = Effect.fn("Tokens.fetchTokens")(function* (where: Statement.Fragment) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT id, person_id, name, created_at, last_used_at, expires_at, revoked_at
    FROM tokens WHERE ${where} ORDER BY created_at DESC, id DESC
  `.pipe(Rows.all(TokenRow));
  const grants = yield* sql`
    SELECT token_id, scope, role_id FROM token_grants ORDER BY scope
  `.pipe(Rows.all(GrantRow));
  return Arr.map(rows, (row): Access.AgentToken => ({
    id: row.id,
    name: row.name,
    ownerId: row.person_id,
    grants: Arr.map(
      Arr.filter(grants, (grant) => grant.token_id === row.id),
      (grant) => ({ scope: grant.scope, roleId: grant.role_id }),
    ),
    createdAt: DateTime.makeUnsafe(row.created_at),
    lastUsedAt: moment(row.last_used_at),
    expiresAt: moment(row.expires_at),
    revokedAt: moment(row.revoked_at),
  }));
});

const requestOf = (row: typeof RequestRow.Type, now: number): Access.ApprovalRequest => ({
  id: row.id,
  tokenId: row.token_id,
  tokenName: row.token_name,
  action: row.action,
  targets: row.targets_json,
  additionalChecks: row.constraints_json._checks ?? [],
  constraints: constraintsOf(row.constraints_json),
  reason: row.reason,
  state: row.state === "asked" && row.expires_at <= now ? "expired" : row.state,
  allowedFor: row.allowed_for,
  createdAt: DateTime.makeUnsafe(row.created_at),
  expiresAt: DateTime.makeUnsafe(row.expires_at),
  decidedAt: moment(row.decided_at),
});

const fetchRequests = Effect.fn("Tokens.fetchRequests")(function* (where: Statement.Fragment) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const rows = yield* sql`
    SELECT r.id, r.token_id, t.name AS token_name, r.action, r.targets_json, r.constraints_json,
      r.reason, r.state, r.allowed_for, r.created_at, r.expires_at, r.decided_at
    FROM approval_requests r JOIN tokens t ON t.id = r.token_id
    WHERE ${where} ORDER BY r.created_at DESC, r.id DESC
  `.pipe(Rows.all(RequestRow));
  return Arr.map(rows, (row) => requestOf(row, now));
});

const DECISIONS: {
  readonly [D in Access.RequestDecision]: {
    readonly state: "allowed" | "rejected";
    readonly allowedFor: "once" | "session" | null;
  };
} = {
  allow_once: { state: "allowed", allowedFor: "once" },
  allow_session: { state: "allowed", allowedFor: "session" },
  reject: { state: "rejected", allowedFor: null },
};

const TokenIdRow = Schema.Struct({ id: Ids.TokenId });
const ExpiryRow = Schema.Struct({ expires_at: Schema.NullOr(Schema.Int) });

/** Caps a child token's expiry to its parent token's expiry so sub-tokens cannot outlive their parent. */
const attenuatedExpiry = Effect.fn("Tokens.attenuatedExpiry")(function* (
  parent: Ids.TokenId | null,
  requested: number | undefined,
) {
  const sql = yield* SqlClient.SqlClient;
  if (parent === null) return requested ?? null;
  const [row] = yield* sql`SELECT expires_at FROM tokens WHERE id = ${parent}`.pipe(
    Rows.all(ExpiryRow),
  );
  const ceiling = row?.expires_at ?? null;
  if (ceiling === null) return requested ?? null;
  return Math.min(requested ?? ceiling, ceiling);
});

const insertGrants = (token: Ids.TokenId, grants: ReadonlyArray<Access.TokenGrant>, now: number) =>
  SqlClient.SqlClient.use((sql) =>
    Effect.forEach(
      grants,
      (grant) => sql`
        INSERT INTO token_grants (token_id, scope, role_id, created_at)
        VALUES (${token}, ${grant.scope}, ${grant.roleId}, ${now})
        ON CONFLICT (token_id, scope) DO UPDATE SET role_id = excluded.role_id
      `,
      { concurrency: 1, discard: true },
    ),
  );

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const credentials = yield* Credentials.Credentials;

  const mint: Shape["mint"] = (principal, input, options) =>
    authorizer.run(
      principal,
      "token.mint",
      { grants: input.grants },
      { name: input.name, expiresAt: input.expiresAt?.epochMilliseconds },
      Effect.fn("Tokens.mint")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const id = yield* Ids.make("tok");
        const now = yield* Clock.currentTimeMillis;
        const parent = proof.actor.kind === "token" ? proof.actor.tokenId : null;
        const expiresAt = yield* attenuatedExpiry(parent, input.expiresAt?.epochMilliseconds);
        const minted = yield* credentials.mint("token", id);
        yield* sql`
          INSERT INTO tokens
            (id, person_id, name, secret_hash, created_at, expires_at, parent_token_id)
          VALUES (${id}, ${proof.actor.personId}, ${input.name}, ${minted.hash}, ${now},
            ${expiresAt}, ${parent})
        `;
        yield* insertGrants(id, proof.targets.grants, now);
        const [token] = yield* fetchTokens(sql`id = ${id}`);
        if (token === undefined) {
          return yield* Effect.die("a minted token returned no row");
        }
        const created: Access.AgentTokenCreated = { token, secret: Redacted.value(minted.secret) };
        return { result: created };
      }),
      options,
    );

  const list: Shape["list"] = (principal) =>
    authorizer.read(principal, (viewer) =>
      SqlClient.SqlClient.use((sql) =>
        Effect.andThen(
          viewer.require("token.list", {}),
          fetchTokens(sql`person_id = ${viewer.actor.personId}`),
        ),
      ),
    );

  const update: Shape["update"] = (principal, token, input, options) =>
    authorizer.run(
      principal,
      "token.update",
      { resource: token, ...(input.grants === undefined ? {} : { grants: input.grants }) },
      { name: input.name },
      Effect.fn("Tokens.update")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const { grants, resource } = proof.targets;
        const owner = proof.actor.personId;
        const now = yield* Clock.currentTimeMillis;
        if (!(yield* PrincipalLoader.ownsToken(owner, resource, now, true))) {
          return yield* NotFound.make({ resource });
        }
        yield* sql`UPDATE tokens SET name = coalesce(${input.name ?? null}, name) WHERE id = ${resource}`;
        const rights: Array<Events.EventDraft> = [];
        if (grants !== undefined) {
          yield* sql`DELETE FROM token_grants WHERE token_id = ${resource}`;
          yield* insertGrants(resource, grants, now);
          const ended = yield* authorizer.invalidateAllowances({
            scope: `person:${owner}`,
            resourceId: resource,
            tokenId: resource,
          });
          rights.push(ended);
        }
        const [updated] = yield* fetchTokens(sql`id = ${resource}`);
        if (updated === undefined) {
          return yield* Effect.die("an updated token returned no row");
        }
        return { result: updated, events: rights };
      }),
      options,
    );

  const revoke: Shape["revoke"] = (principal, token, options) =>
    authorizer.run(
      principal,
      "token.revoke",
      { resource: token },
      {},
      Effect.fn("Tokens.revoke")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const { resource } = proof.targets;
        const owner = proof.actor.personId;
        const now = yield* Clock.currentTimeMillis;
        if (!(yield* PrincipalLoader.ownsToken(owner, resource, now, false))) {
          return yield* NotFound.make({ resource });
        }
        yield* sql`UPDATE tokens SET revoked_at = ${now} WHERE id = ${resource}`;
        const descendants = yield* sql`
          WITH RECURSIVE minted (id) AS (
            SELECT id FROM tokens WHERE parent_token_id = ${resource}
            UNION SELECT t.id FROM tokens t JOIN minted ON t.parent_token_id = minted.id
          )
          UPDATE tokens SET revoked_at = ${now}
          WHERE id IN (SELECT id FROM minted) AND revoked_at IS NULL
          RETURNING id
        `.pipe(Rows.all(TokenIdRow));
        const rights = yield* Effect.forEach(
          [resource, ...Arr.map(descendants, (row) => row.id)],
          (tokenId) =>
            authorizer.invalidateAllowances({
              scope: `person:${owner}`,
              resourceId: tokenId,
              tokenId,
            }),
          { concurrency: 1 },
        );
        return { result: undefined, events: rights };
      }),
      options,
    );

  const requests: Shape["requests"] = (principal) =>
    authorizer.read(principal, (viewer) =>
      SqlClient.SqlClient.use((sql) =>
        Effect.andThen(
          viewer.require("request.list", {}),
          fetchRequests(sql`r.person_id = ${viewer.actor.personId}`),
        ),
      ),
    );

  const allowances: Shape["allowances"] = (principal) =>
    authorizer.read(
      principal,
      Effect.fn("Tokens.allowances")(function* (viewer) {
        const sql = yield* SqlClient.SqlClient;
        yield* viewer.require("request.list", {});
        const now = yield* Clock.currentTimeMillis;
        const rows = yield* sql`
          SELECT id, request_id, token_id, action, targets_json, constraints_json, created_at,
            expires_at
          FROM session_allowances
          WHERE person_id = ${viewer.actor.personId} AND expires_at > ${now}
          ORDER BY created_at DESC, id DESC
        `.pipe(Rows.all(AllowanceRow));
        return Arr.map(rows, (row): Access.SessionAllowance => ({
          id: row.id,
          requestId: row.request_id,
          tokenId: row.token_id,
          action: row.action,
          targets: row.targets_json,
          additionalChecks: row.constraints_json._checks ?? [],
          constraints: constraintsOf(row.constraints_json),
          createdAt: DateTime.makeUnsafe(row.created_at),
          expiresAt: DateTime.makeUnsafe(row.expires_at),
        }));
      }),
    );

  const allowSession = Effect.fn("Tokens.allowSession")(function* (
    request: Ids.RequestId,
    now: number,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const id = yield* Ids.make("als");
    yield* sql`
      INSERT INTO session_allowances
        (id, request_id, token_id, person_id, action, targets_json, constraints_json, created_at,
          expires_at)
      SELECT ${id}, id, token_id, person_id, action, targets_json, constraints_json, ${now},
        ${now + ALLOWANCE_TTL_MS}
      FROM approval_requests WHERE id = ${request}
    `;
  });

  const decide: Shape["decide"] = (principal, request, decision, options) =>
    principal.kind === "token"
      ? Effect.fail(TokenCannotDecideRequest.make({}))
      : authorizer.run(
          principal,
          "request.decide",
          { resource: request },
          { decision },
          Effect.fn("Tokens.decide")(function* (proof) {
            const sql = yield* SqlClient.SqlClient;
            const { resource } = proof.targets;
            const owner = proof.actor.personId;
            const now = yield* Clock.currentTimeMillis;
            const pending = sql`r.id = ${resource} AND r.person_id = ${owner}`;
            const asked = yield* fetchRequests(pending).pipe(
              Effect.flatMap(Rows.firstOr(() => NotFound.make({ resource }))),
            );
            if (asked.state !== "asked") {
              return yield* Conflict.make({
                code: "request_not_pending",
                detail: "This request was already answered or expired.",
              });
            }
            const askedExpiresAt = DateTime.toEpochMillis(asked.expiresAt);
            const nextExpiresAt =
              decision === "reject"
                ? askedExpiresAt
                : Math.max(askedExpiresAt, now + REQUEST_TTL_MS);
            if (decision !== "reject") {
              const standing = yield* PrincipalLoader.standing(
                { kind: "token", id: asked.tokenId },
                now,
              );
              if (standing === undefined) {
                return yield* Conflict.make({
                  code: "request_not_pending",
                  detail: "This request was already answered or expired.",
                });
              }
            }
            const { allowedFor, state } = DECISIONS[decision];
            yield* sql`
              UPDATE approval_requests
              SET state = ${state}, allowed_for = ${allowedFor}, decided_at = ${now},
                expires_at = ${nextExpiresAt}
              WHERE id = ${resource}
            `;
            if (allowedFor === "session") {
              yield* allowSession(resource, now);
            }
            const [decided] = yield* fetchRequests(pending);
            const changed: Events.EventDraft = {
              type: "request.changed",
              at: DateTime.makeUnsafe(now),
              scope: `person:${owner}`,
              resourceId: resource,
              revision: null,
              data: { state },
            };
            return { result: decided ?? asked, events: [changed] };
          }),
          options,
        );

  return Tokens.of({ mint, list, update, revoke, requests, allowances, decide });
});

export const layer = Layer.effect(Tokens, make);
