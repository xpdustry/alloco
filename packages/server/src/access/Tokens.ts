import { Access, Ids } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { Statement } from "effect/sql";

// fallow-ignore-next-line boundary-violation -- it only writes rows, and needs nothing else of ops/.
import * as Alerts from "#ops/Alerts.ts";
import * as EndedAlerts from "#store/EndedAlerts.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Invalid, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { asThemselves, Authorizer, rightsChanged } from "./Authorizer.ts";
import * as Credentials from "./Credentials.ts";
import { actorKey, type Principal } from "./PrincipalLoader.ts";
import * as Writes from "./Writes.ts";

const Moment = Schema.NullOr(Schema.DateTimeUtcFromMillis);

const TokenRow = Schema.Struct({
  ...Access.AgentToken.fields,
  grants: Schema.fromJsonString(Access.AgentToken.fields.grants),
  followsOwner: Schema.BooleanFromBit,
  createdAt: Schema.DateTimeUtcFromMillis,
  lastUsedAt: Moment,
  expiresAt: Moment,
  revokedAt: Moment,
});

/** Tokens with their grants: roles first, then permissions. */
const fetchTokens = (where: Statement.Fragment) =>
  ReadSql.use(
    (sql) => sql`
      SELECT t.id, t.name, t.person_id AS ownerId, t.follows_owner AS followsOwner,
        t.created_at AS createdAt, t.last_used_at AS lastUsedAt, t.expires_at AS expiresAt,
        t.revoked_at AS revokedAt,
        (SELECT json_group_array(
            json(iif(g.role_id IS NULL, json_object('scope', g.scope, 'permission', g.permission),
              json_object('scope', g.scope, 'roleId', g.role_id)))
            ORDER BY g.role_id IS NULL, g.scope, g.permission)
          FROM token_grant g
          WHERE g.token_id = t.id AND coalesce(g.role_id, g.permission) IS NOT NULL) AS grants
      FROM token t WHERE ${where} ORDER BY t.created_at DESC, t.id DESC
    `,
  ).pipe(Rows.all(TokenRow));

const fetchOne = (id: Ids.TokenId) =>
  ReadSql.use((sql) => fetchTokens(sql`t.id = ${id}`)).pipe(
    Effect.flatMap(Rows.firstOr(() => NotFound.make({ resource: id }))),
  );

/** A token holds one role per place, a later one replacing an earlier. */
const insertGrants = (token: Ids.TokenId, grants: ReadonlyArray<Access.TokenGrant>, now: number) =>
  WriteSql.use((sql) =>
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
              ON CONFLICT DO NOTHING
            `,
      { concurrency: 1, discard: true },
    ),
  );

/** The expiry asked for, in milliseconds; one in the past is refused. */
const expiryOf = (expiresAt: DateTime.Utc | null, now: number) =>
  expiresAt !== null && expiresAt.epochMilliseconds <= now
    ? Invalid.make({
        code: "invalid_expiry",
        detail:
          "The expiry is in the past: give a later date, or null for a token that never expires.",
        pointer: "/expiresAt",
      })
    : Effect.succeed(expiresAt === null ? null : expiresAt.epochMilliseconds);

const spellExpiry = ({ expiresAt }: Access.AgentToken) =>
  expiresAt === null ? "never" : DateTime.formatIso(expiresAt);

const TokenIdRow = Schema.Struct({ id: Ids.TokenId });

/** Revokes `token` and whatever it minted, when tokens still could. */
const end = Effect.fn("Tokens.end")(function* (token: Ids.TokenId, actor: Access.Actor) {
  const sql = yield* WriteSql;
  const now = yield* Clock.currentTimeMillis;
  const { ownerId, revokedAt } = yield* fetchOne(token);
  if (revokedAt !== null) return yield* NotFound.make({ resource: token });
  // A trigger ends the token's alerts: told here, so its owner's bell clears.
  const [ended, alerts] = yield* EndedAlerts.during(
    sql`
      WITH RECURSIVE minted (id) AS (
        SELECT ${token}
        UNION SELECT t.id FROM token t JOIN minted ON t.parent_token_id = minted.id
      )
      UPDATE token SET revoked_at = ${now}
      WHERE id IN (SELECT id FROM minted) AND revoked_at IS NULL RETURNING id
    `.pipe(Rows.all(TokenIdRow)),
  );
  const rights = yield* Effect.forEach(
    ended,
    ({ id }) => rightsChanged({ scope: `person:${ownerId}`, resourceId: id }),
    { concurrency: 1 },
  );
  const filed = yield* Writes.file({
    home: Access.NODE_SCOPE,
    actor,
    verb: "access.token.revoked",
    detail: { tokenId: token, descendants: String(ended.length - 1) },
  });
  return { result: undefined, events: [...rights, ...alerts, filed] };
});

/** A person's agent tokens. Only a person makes, changes or revokes one, and only their own. */
export const Tokens = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const credentials = yield* Credentials.Credentials;

  /** Answers the secret once. */
  const mint = (principal: Principal, input: Access.TokenMint) =>
    authorizer.run(
      principal,
      "token.mint",
      { grants: input.grants },
      Effect.fn("Tokens.mint")(function* ({ actor }) {
        const sql = yield* WriteSql;
        const now = yield* Clock.currentTimeMillis;
        const expiresAt = yield* expiryOf(input.expiresAt, now);
        const followsOwner = input.followsOwner === true;
        const id = yield* Ids.make("tok");
        const minted = yield* credentials.mint("token", id);
        yield* sql`
          INSERT INTO token
            (id, person_id, name, secret_hash, created_at, expires_at, follows_owner)
          VALUES (${id}, ${actor.personId}, ${input.name}, ${minted.hash}, ${now}, ${expiresAt},
            ${followsOwner ? 1 : 0})
        `;
        yield* insertGrants(id, input.grants, now);
        const token = yield* fetchOne(id);
        const filed = yield* Writes.file({
          home: Access.NODE_SCOPE,
          actor: actorKey(actor),
          verb: "access.token.created",
          detail: {
            tokenId: id,
            grants: followsOwner ? "owner" : String(token.grants.length),
            expires: spellExpiry(token),
          },
        });
        return { result: { token, secret: Redacted.value(minted.secret) }, events: [filed] };
      }),
    );

  const list = (principal: Principal) =>
    authorizer.read(
      principal,
      Effect.fn("Tokens.list")(function* (viewer) {
        const sql = yield* ReadSql;
        yield* viewer.require("token.list", {});
        yield* asThemselves(viewer, "token.list", "Someone's tokens are theirs alone to see.");
        return yield* fetchTokens(sql`t.person_id = ${viewer.actor.personId}`);
      }),
    );

  const update = (principal: Principal, id: Ids.TokenId, input: Access.TokenUpdate) => {
    const { expiresAt, grants, name } = input;
    return authorizer.run(
      principal,
      "token.update",
      { resource: id, ...(grants === undefined ? {} : { grants }) },
      Effect.fn("Tokens.update")(function* ({ actor }) {
        const sql = yield* WriteSql;
        const now = yield* Clock.currentTimeMillis;
        const before = yield* fetchOne(id);
        if (grants !== undefined && before.followsOwner) {
          return yield* Invalid.make({
            code: "invalid_token_grants",
            detail:
              "This token follows your account permissions and cannot have explicit grants. Rename it, or revoke it and mint a new token.",
            pointer: "/grants",
          });
        }
        const expiry =
          expiresAt === undefined
            ? (before.expiresAt?.epochMilliseconds ?? null)
            : yield* expiryOf(expiresAt, now);
        yield* sql`
          UPDATE token SET name = ${name ?? before.name}, expires_at = ${expiry} WHERE id = ${id}
        `;
        // `TokenExpiry` warns again if the new expiry is near too.
        const alerts =
          expiry === (before.expiresAt?.epochMilliseconds ?? null)
            ? []
            : yield* Alerts.resolve("token_expiring", `token:${id}`, now);
        if (grants !== undefined) {
          yield* sql`DELETE FROM token_grant WHERE token_id = ${id}`;
          yield* insertGrants(id, grants, now);
        }
        const updated = yield* fetchOne(id);
        const rights =
          grants === undefined
            ? []
            : [yield* rightsChanged({ scope: `person:${actor.personId}`, resourceId: id })];
        const filed = yield* Writes.file({
          home: Access.NODE_SCOPE,
          actor: actorKey(actor),
          verb: "access.token.updated",
          detail: {
            tokenId: id,
            grantsChanged: grants !== undefined,
            grants: String(updated.grants.length),
            ...(expiresAt === undefined ? {} : { expires: spellExpiry(updated) }),
          },
        });
        return { result: updated, events: [...rights, ...alerts, filed] };
      }),
    );
  };

  const revoke = (principal: Principal, id: Ids.TokenId) =>
    authorizer.run(principal, "token.revoke", { resource: id }, ({ actor }) =>
      end(id, actorKey(actor)),
    );

  /** Signs out the token a request came with. */
  const revokeSelf = (id: Ids.TokenId) =>
    authorizer.runSystem("token signed out", "token.revokeSelf", { resource: id }, () =>
      end(id, `token:${id}`).pipe(
        Effect.catchTags({ NotFound: () => Effect.succeed({ result: undefined }) }),
      ),
    );

  return { mint, list, update, revoke, revokeSelf };
});
