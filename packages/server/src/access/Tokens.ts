import { Access, Ids } from "@alloco/contract";
import { Permissions } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Order from "effect/Order";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { SqlClient, type Statement } from "effect/sql";

import * as EndedAlerts from "#events/EndedAlerts.ts";
import type { CommitFailure } from "#store/Commit.ts";
import { Invalid, NotFound } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

import { append } from "./AccessHistory.ts";
import {
  Authorizer,
  type ReadFailure,
  rightsChanged,
  type RunFailure,
  type Seen,
} from "./Authorizer.ts";
import * as Credentials from "./Credentials.ts";
import type { Forbidden } from "./Errors.ts";
import * as Policy from "./Policy.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";

interface Shape {
  /**
   * Mints an agent token within the caller's own grants; returns the plaintext secret once. Only
   * a person does: no token mints another.
   */
  readonly mint: (
    principal: PrincipalLoader.Principal,
    input: Access.TokenMint,
  ) => Effect.Effect<Access.AgentTokenCreated, RunFailure<Invalid>>;
  readonly list: (
    principal: PrincipalLoader.Principal,
  ) => Effect.Effect<Seen<ReadonlyArray<Access.AgentToken>>, ReadFailure<Forbidden | NotFound>>;
  /**
   * Renames a live token, replaces its grants, or changes its expiry, adding no grant beyond what
   * its owner holds. Those it keeps are kept as they are, though they give nothing its owner lost.
   * Only a person does. A token that follows its owner holds no grants, and is never given some.
   */
  readonly update: (
    principal: PrincipalLoader.Principal,
    token: Ids.TokenId,
    input: Access.TokenUpdate,
  ) => Effect.Effect<Access.AgentToken, RunFailure<Invalid | NotFound>>;
  readonly revoke: (
    principal: PrincipalLoader.Principal,
    token: Ids.TokenId,
  ) => Effect.Effect<void, RunFailure<NotFound>>;
  /**
   * Revokes the token a request came with, and whatever it once minted: signing out a token. The
   * caller is the token, so this never reaches the other tokens its owner minted.
   */
  readonly revokeSelf: (token: Ids.TokenId) => Effect.Effect<void, CommitFailure>;
}

export class Tokens extends Context.Service<Tokens, Shape>()("alloco/access/Tokens") {}

const Timestamp = Schema.NullOr(Schema.Int);

const TokenRow = Schema.Struct({
  id: Ids.TokenId,
  person_id: Ids.PersonId,
  name: Schema.String,
  created_at: Schema.Int,
  last_used_at: Timestamp,
  expires_at: Timestamp,
  revoked_at: Timestamp,
  follows_owner: Schema.Literals([0, 1]),
});
const GrantRow = Schema.Struct({
  token_id: Ids.TokenId,
  scope: Access.Scope,
  role_id: Schema.NullOr(Ids.RoleId),
  permission: Schema.NullOr(Access.Permission),
});

const grantOf = (row: typeof GrantRow.Type): ReadonlyArray<Access.TokenGrant> => {
  if (row.role_id !== null) return [{ scope: row.scope, roleId: row.role_id }];
  return row.permission === null ? [] : [{ scope: row.scope, permission: row.permission }];
};

const CATALOG_ORDER = new Map(Arr.map(Permissions.PERMISSION_IDS, (id, index) => [id, index]));

/** Roles first, then permissions; each kind by place, permissions in catalog order there. */
const grantOrder = Order.combineAll([
  Order.mapInput(Order.Boolean, (row: typeof GrantRow.Type) => row.role_id === null),
  Order.mapInput(Order.String, (row: typeof GrantRow.Type) => row.scope),
  Order.mapInput(Order.Number, (row: typeof GrantRow.Type) =>
    row.permission === null ? -1 : (CATALOG_ORDER.get(row.permission) ?? -1),
  ),
]);

const moment = (millis: number | null) => (millis === null ? null : DateTime.makeUnsafe(millis));

/** Tokens matching `where` (over `token t`), each with its grants: roles first, then permissions. */
const fetchTokens = Effect.fn("Tokens.fetchTokens")(function* (where: Statement.Fragment) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT t.id, t.person_id, t.name, t.created_at, t.last_used_at, t.expires_at, t.revoked_at,
      t.follows_owner
    FROM token t WHERE ${where} ORDER BY t.created_at DESC, t.id DESC
  `.pipe(Rows.all(TokenRow));
  const grants = yield* sql`
    SELECT g.token_id, g.scope, g.role_id, g.permission FROM token_grant g
    WHERE g.token_id IN (SELECT t.id FROM token t WHERE ${where})
  `.pipe(Rows.all(GrantRow), Effect.map(Arr.sort(grantOrder)));
  return Arr.map(rows, (row): Access.AgentToken => ({
    id: row.id,
    name: row.name,
    ownerId: row.person_id,
    grants: Arr.flatMap(
      Arr.filter(grants, (grant) => grant.token_id === row.id),
      grantOf,
    ),
    followsOwner: row.follows_owner === 1,
    createdAt: DateTime.makeUnsafe(row.created_at),
    lastUsedAt: moment(row.last_used_at),
    expiresAt: moment(row.expires_at),
    revokedAt: moment(row.revoked_at),
  }));
});

const TokenIdRow = Schema.Struct({ id: Ids.TokenId });

/** A token holds one role per place, a later one replacing an earlier, and each permission once there. */
const insertGrants = (token: Ids.TokenId, grants: ReadonlyArray<Access.TokenGrant>, now: number) =>
  SqlClient.SqlClient.use((sql) =>
    Effect.forEach(
      grants,
      (grant) =>
        "roleId" in grant
          ? sql`
              INSERT INTO token_grant (token_id, scope, role_id, created_at)
              VALUES (${token}, ${grant.scope}, ${grant.roleId}, ${now})
              ON CONFLICT (token_id, scope) WHERE role_id IS NOT NULL
              DO UPDATE SET role_id = excluded.role_id
            `
          : sql`
              INSERT INTO token_grant (token_id, scope, permission, created_at)
              VALUES (${token}, ${grant.scope}, ${grant.permission}, ${now})
              ON CONFLICT (token_id, scope, permission) WHERE permission IS NOT NULL DO NOTHING
            `,
      { concurrency: 1, discard: true },
    ),
  );

const followsOwner = (token: Ids.TokenId) =>
  SqlClient.SqlClient.use(
    (sql) => sql`SELECT count(*) AS count FROM token WHERE id = ${token} AND follows_owner = 1`,
  ).pipe(
    Rows.count,
    Effect.map((count) => count > 0),
  );

/** Revokes `token` and whatever it minted, filed under `actor`; the events to publish with it. */
const end = Effect.fn("Tokens.end")(function* (
  token: Ids.TokenId,
  owner: Ids.PersonId,
  now: number,
  actor: Access.Actor,
) {
  const sql = yield* SqlClient.SqlClient;
  // Revoking ends the token's alerts, in a trigger: told here, so its owner's bell clears.
  const [descendants, alerts] = yield* EndedAlerts.during(
    Effect.gen(function* () {
      yield* sql`UPDATE token SET revoked_at = ${now} WHERE id = ${token}`;
      // Tokens once minted others; whatever one minted ends with it.
      return yield* sql`
        WITH RECURSIVE minted (id) AS (
          SELECT id FROM token WHERE parent_token_id = ${token}
          UNION SELECT t.id FROM token t JOIN minted ON t.parent_token_id = minted.id
        )
        UPDATE token SET revoked_at = ${now}
        WHERE id IN (SELECT id FROM minted) AND revoked_at IS NULL
        RETURNING id
      `.pipe(Rows.all(TokenIdRow));
    }),
  );
  const events = yield* Effect.forEach(
    [token, ...Arr.map(descendants, (row) => row.id)],
    (tokenId) => rightsChanged({ scope: `person:${owner}`, resourceId: tokenId }),
    { concurrency: 1 },
  );
  const filed = yield* append({
    home: Access.NODE_SCOPE,
    at: now,
    actor,
    verb: "access.token.revoked",
    detail: { tokenId: token, descendants: String(descendants.length) },
  });
  return [...events, ...alerts, filed];
});

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const credentials = yield* Credentials.Credentials;

  const mint: Shape["mint"] = (principal, input) =>
    authorizer.run(
      principal,
      "token.mint",
      { grants: input.grants },
      Effect.fn("Tokens.mint")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const now = yield* Clock.currentTimeMillis;
        const expiresAt = input.expiresAt === null ? null : input.expiresAt.epochMilliseconds;
        const followsOwner = input.followsOwner === true;
        if (expiresAt !== null && expiresAt <= now) {
          return yield* Invalid.make({
            code: "invalid_expiry",
            detail:
              "The expiry is in the past: give a later date, or null for a token that never expires.",
          });
        }
        const id = yield* Ids.make("tok");
        const minted = yield* credentials.mint("token", id);
        yield* sql`
          INSERT INTO token (id, person_id, name, secret_hash, created_at, expires_at, follows_owner)
          VALUES (${id}, ${proof.actor.personId}, ${input.name}, ${minted.hash}, ${now},
            ${expiresAt}, ${followsOwner ? 1 : 0})
        `;
        yield* insertGrants(id, proof.targets.grants, now);
        const [token] = yield* fetchTokens(sql`t.id = ${id}`);
        if (token === undefined) {
          return yield* Effect.die("a minted token returned no row");
        }
        const created: Access.AgentTokenCreated = { token, secret: Redacted.value(minted.secret) };
        const filed = yield* append({
          home: Access.NODE_SCOPE,
          at: now,
          actor: PrincipalLoader.actorKey(proof.actor),
          verb: "access.token.created",
          detail: {
            tokenId: id,
            grants: followsOwner ? "owner" : String(token.grants.length),
            expires: token.expiresAt === null ? "never" : DateTime.formatIso(token.expiresAt),
          },
        });
        return { result: created, events: [filed] };
      }),
    );

  const list: Shape["list"] = (principal) =>
    authorizer.read(principal, (viewer) =>
      SqlClient.SqlClient.use((sql) =>
        viewer
          .require("token.list", {})
          .pipe(
            Effect.andThen(
              Policy.asThemselves(
                viewer,
                "token.list",
                "Someone's tokens are theirs alone to see.",
              ),
            ),
            Effect.andThen(fetchTokens(sql`t.person_id = ${viewer.actor.personId}`)),
          ),
      ),
    );

  const update: Shape["update"] = (principal, token, input) =>
    authorizer.run(
      principal,
      "token.update",
      { resource: token, ...(input.grants === undefined ? {} : { grants: input.grants }) },
      Effect.fn("Tokens.update")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const { grants, resource } = proof.targets;
        const owner = proof.actor.personId;
        const now = yield* Clock.currentTimeMillis;
        if (!(yield* PrincipalLoader.ownsToken(owner, resource, now, true))) {
          return yield* NotFound.make({ resource });
        }
        if (grants !== undefined && (yield* followsOwner(resource))) {
          return yield* Invalid.make({
            code: "invalid_token_grants",
            detail:
              "This token follows your account and holds no grants of its own: rename it, or revoke it and mint another.",
            pointer: "/grants",
          });
        }
        const expiresAt =
          input.expiresAt === undefined || input.expiresAt === null
            ? null
            : input.expiresAt.epochMilliseconds;
        if (expiresAt !== null && expiresAt <= now) {
          return yield* Invalid.make({
            code: "invalid_expiry",
            detail:
              "The expiry is in the past: give a later date, or null for a token that never expires.",
            pointer: "/expiresAt",
          });
        }
        const expires = input.expiresAt !== undefined;
        yield* sql`
          UPDATE token SET name = coalesce(${input.name ?? null}, name),
            expires_at = CASE WHEN ${expires ? 1 : 0} = 1 THEN ${expiresAt} ELSE expires_at END
          WHERE id = ${resource}
        `;
        if (grants !== undefined) {
          yield* sql`DELETE FROM token_grant WHERE token_id = ${resource}`;
          yield* insertGrants(resource, grants, now);
        }
        const [updated] = yield* fetchTokens(sql`t.id = ${resource}`);
        if (updated === undefined) {
          return yield* Effect.die("an updated token returned no row");
        }
        const changed =
          grants === undefined
            ? []
            : [yield* rightsChanged({ scope: `person:${owner}`, resourceId: resource })];
        const filed = yield* append({
          home: Access.NODE_SCOPE,
          at: now,
          actor: PrincipalLoader.actorKey(proof.actor),
          verb: "access.token.updated",
          detail: {
            tokenId: resource,
            grantsChanged: grants !== undefined,
            grants: String(updated.grants.length),
            ...(expires
              ? {
                  expires:
                    updated.expiresAt === null ? "never" : DateTime.formatIso(updated.expiresAt),
                }
              : {}),
          },
        });
        return { result: updated, events: [...changed, filed] };
      }),
    );

  const revoke: Shape["revoke"] = (principal, token) =>
    authorizer.run(
      principal,
      "token.revoke",
      { resource: token },
      Effect.fn("Tokens.revoke")(function* (proof) {
        const { resource } = proof.targets;
        const owner = proof.actor.personId;
        const now = yield* Clock.currentTimeMillis;
        if (!(yield* PrincipalLoader.ownsToken(owner, resource, now, false))) {
          return yield* NotFound.make({ resource });
        }
        const events = yield* end(resource, owner, now, PrincipalLoader.actorKey(proof.actor));
        return { result: undefined, events };
      }),
    );

  const revokeSelf: Shape["revokeSelf"] = (token) =>
    authorizer.runSystem(
      "token signed out",
      "token.revokeSelf",
      { resource: token },
      Effect.fn("Tokens.revokeSelf")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const { resource } = proof.targets;
        const now = yield* Clock.currentTimeMillis;
        const [held] = yield* sql`
          SELECT person_id FROM token WHERE id = ${resource} AND revoked_at IS NULL
        `.pipe(Rows.all(Schema.Struct({ person_id: Ids.PersonId })));
        if (held === undefined) return { result: undefined };
        const events = yield* end(resource, held.person_id, now, `token:${resource}`);
        return { result: undefined, events };
      }),
    );

  return Tokens.of({ mint, list, update, revoke, revokeSelf });
});

export const layer = Layer.effect(Tokens, make);
