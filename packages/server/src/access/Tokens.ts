import { Access, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { SqlClient, type Statement } from "effect/sql";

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
  /** Renames a live token or replaces its grants, within what its owner holds. Only a person does. */
  readonly update: (
    principal: PrincipalLoader.Principal,
    token: Ids.TokenId,
    input: Access.TokenUpdate,
  ) => Effect.Effect<Access.AgentToken, RunFailure<NotFound>>;
  readonly revoke: (
    principal: PrincipalLoader.Principal,
    token: Ids.TokenId,
  ) => Effect.Effect<void, RunFailure<NotFound>>;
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
});
const GrantRow = Schema.Struct({
  token_id: Ids.TokenId,
  scope: Access.Scope,
  role_id: Schema.NullOr(Ids.RoleId),
  category: Schema.NullOr(Access.Category),
  level: Schema.NullOr(Access.GrantedLevel),
});

const grantOf = (row: typeof GrantRow.Type): ReadonlyArray<Access.TokenGrant> => {
  if (row.role_id !== null) return [{ scope: row.scope, roleId: row.role_id }];
  return row.category === null || row.level === null
    ? []
    : [{ scope: row.scope, category: row.category, level: row.level }];
};

const moment = (millis: number | null) => (millis === null ? null : DateTime.makeUnsafe(millis));

/** Tokens matching `where` (over `token t`), each with its grants: roles first, then levels. */
const fetchTokens = Effect.fn("Tokens.fetchTokens")(function* (where: Statement.Fragment) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT t.id, t.person_id, t.name, t.created_at, t.last_used_at, t.expires_at, t.revoked_at
    FROM token t WHERE ${where} ORDER BY t.created_at DESC, t.id DESC
  `.pipe(Rows.all(TokenRow));
  const grants = yield* sql`
    SELECT g.token_id, g.scope, g.role_id, g.category, g.level FROM token_grant g
    WHERE g.token_id IN (SELECT t.id FROM token t WHERE ${where})
    ORDER BY g.role_id IS NULL, g.scope, g.category
  `.pipe(Rows.all(GrantRow));
  return Arr.map(rows, (row): Access.AgentToken => ({
    id: row.id,
    name: row.name,
    ownerId: row.person_id,
    grants: Arr.flatMap(
      Arr.filter(grants, (grant) => grant.token_id === row.id),
      grantOf,
    ),
    createdAt: DateTime.makeUnsafe(row.created_at),
    lastUsedAt: moment(row.last_used_at),
    expiresAt: moment(row.expires_at),
    revokedAt: moment(row.revoked_at),
  }));
});

const TokenIdRow = Schema.Struct({ id: Ids.TokenId });

/** A token holds one role per place, and one level per category and place: a later grant replaces an earlier. */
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
              INSERT INTO token_grant (token_id, scope, category, level, created_at)
              VALUES (${token}, ${grant.scope}, ${grant.category}, ${grant.level}, ${now})
              ON CONFLICT (token_id, scope, category) WHERE category IS NOT NULL
              DO UPDATE SET level = excluded.level
            `,
      { concurrency: 1, discard: true },
    ),
  );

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
          INSERT INTO token (id, person_id, name, secret_hash, created_at, expires_at)
          VALUES (${id}, ${proof.actor.personId}, ${input.name}, ${minted.hash}, ${now},
            ${expiresAt})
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
            grants: String(token.grants.length),
            expires: token.expiresAt === null ? "never" : DateTime.formatIso(token.expiresAt),
          },
        });
        return { result: created, events: [filed] };
      }),
    );

  const list: Shape["list"] = (principal) =>
    authorizer.read(principal, (viewer) =>
      SqlClient.SqlClient.use((sql) =>
        Effect.andThen(
          viewer.require("token.list", {}),
          fetchTokens(sql`t.person_id = ${viewer.actor.personId}`),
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
        yield* sql`UPDATE token SET name = coalesce(${input.name ?? null}, name) WHERE id = ${resource}`;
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
        const sql = yield* SqlClient.SqlClient;
        const { resource } = proof.targets;
        const owner = proof.actor.personId;
        const now = yield* Clock.currentTimeMillis;
        if (!(yield* PrincipalLoader.ownsToken(owner, resource, now, false))) {
          return yield* NotFound.make({ resource });
        }
        yield* sql`UPDATE token SET revoked_at = ${now} WHERE id = ${resource}`;
        // Tokens once minted others; whatever one minted ends with it.
        const descendants = yield* sql`
          WITH RECURSIVE minted (id) AS (
            SELECT id FROM token WHERE parent_token_id = ${resource}
            UNION SELECT t.id FROM token t JOIN minted ON t.parent_token_id = minted.id
          )
          UPDATE token SET revoked_at = ${now}
          WHERE id IN (SELECT id FROM minted) AND revoked_at IS NULL
          RETURNING id
        `.pipe(Rows.all(TokenIdRow));
        const events = yield* Effect.forEach(
          [resource, ...Arr.map(descendants, (row) => row.id)],
          (tokenId) => rightsChanged({ scope: `person:${owner}`, resourceId: tokenId }),
          { concurrency: 1 },
        );
        const filed = yield* append({
          home: Access.NODE_SCOPE,
          at: now,
          actor: PrincipalLoader.actorKey(proof.actor),
          verb: "access.token.revoked",
          detail: { tokenId: resource, descendants: String(descendants.length) },
        });
        return { result: undefined, events: [...events, filed] };
      }),
    );

  return Tokens.of({ mint, list, update, revoke });
});

export const layer = Layer.effect(Tokens, make);
