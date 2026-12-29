import { Access, Ids } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Statement } from "effect/sql";

import * as EndedAlerts from "#store/EndedAlerts.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Invalid, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { Authorizer, rightsChanged } from "./Authorizer.ts";
import * as PermissionRules from "./PermissionRules.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";
import type { Principal } from "./PrincipalLoader.ts";
import * as Writes from "./Writes.ts";

const ShareRow = Schema.Struct({
  ...Access.Share.fields,
  createdAt: Schema.DateTimeUtcFromMillis,
  revokedAt: Schema.NullOr(Schema.DateTimeUtcFromMillis),
});

const fetchShares = (where: Statement.Fragment) =>
  ReadSql.use(
    (sql) => sql`
      SELECT s.id, s.source_organisation_id AS sourceOrganisationId,
        o.name AS sourceOrganisationName, s.scope, u.name,
        s.receiving_organisation_id AS receivingOrganisationId, s.created_at AS createdAt,
        s.revoked_at AS revokedAt
      FROM share s
      JOIN organisation o ON o.id = s.source_organisation_id
      JOIN unit u ON s.scope = 'unit:' || u.id
      WHERE ${where} ORDER BY s.created_at, s.id
    `,
  ).pipe(Rows.all(ShareRow));

const isPersonId = Schema.is(Ids.PersonId);
const isTokenId = Schema.is(Ids.TokenId);

/** The organisations `actor` is a member of; none once the account or token is gone. */
const seenBy = Effect.fn("Shares.seenBy")(function* (actor: Access.Actor) {
  if (actor === "system") return "all";
  const id = actor.slice(actor.indexOf(":") + 1);
  if (isTokenId(id)) {
    const now = yield* Clock.currentTimeMillis;
    return yield* PrincipalLoader.loadSubject({ kind: "token", id }, now).pipe(
      Effect.map(({ subject }) => PermissionRules.organisationsSeen(subject)),
      Effect.catchTags({ Unauthenticated: () => Effect.succeed(new Set<Ids.OrgId>()) }),
    );
  }
  const holder = isPersonId(id) ? yield* PrincipalLoader.loadPerson(id) : undefined;
  return PermissionRules.organisationsSeen(PrincipalLoader.personSubject(holder ?? []));
});

const LiveRow = Schema.Struct({ id: Ids.OrgId });

/**
 * Files the start or end of `shares` in both organisations, but for a deleted one. One the actor is
 * not a member of learns that the other organisation did it, never who; `acting` always learns, as
 * a delete can finish after whoever asked for it lost their access.
 */
const fileShares = Effect.fn("Shares.file")(function* (change: {
  readonly shares: ReadonlyArray<typeof ShareRow.Type>;
  readonly actor: Access.Actor;
  readonly acting?: Ids.OrgId;
  readonly because?: "server_deleted" | "organisation_deleted";
}) {
  const { acting, actor, because, shares } = change;
  if (shares.length === 0) return [];
  const sql = yield* ReadSql;
  const seen = yield* seenBy(actor);
  const orgs = shares.flatMap((s) => [s.sourceOrganisationId, s.receivingOrganisationId]);
  const live = yield* sql`
    SELECT id FROM organisation WHERE ${sql.in("id", Arr.dedupe(orgs))} AND deleted_at IS NULL
  `.pipe(Rows.all(LiveRow));
  const entries = shares.flatMap((share) =>
    [share.sourceOrganisationId, share.receivingOrganisationId]
      .filter((home) => live.some(({ id }) => id === home))
      .map((home) => ({ home, share })),
  );
  return yield* Effect.forEach(
    entries,
    ({ home, share }) =>
      Writes.file({
        home,
        actor: home === acting || seen === "all" || seen.has(home) ? actor : "other-organisation",
        verb: share.revokedAt === null ? "access.share.created" : "access.share.revoked",
        detail: {
          shareId: share.id,
          scope: share.scope,
          server: share.name,
          sourceOrganisationId: share.sourceOrganisationId,
          receivingOrganisationId: share.receivingOrganisationId,
          ...(home === share.receivingOrganisationId
            ? { sourceOrganisation: share.sourceOrganisationName }
            : {}),
          ...(because === undefined ? {} : { because }),
        },
      }),
    { concurrency: 1 },
  );
});

const ShareIdRow = Schema.Struct({ id: Ids.ShareId });

/** Ends the live shares `which` picks. */
const revokeShares = Effect.fn("Shares.revokeAll")(function* (which: Statement.Fragment) {
  const sql = yield* WriteSql;
  const now = yield* Clock.currentTimeMillis;
  const revoked = yield* sql`
    UPDATE share SET revoked_at = ${now} WHERE ${which} AND revoked_at IS NULL RETURNING id
  `.pipe(Rows.all(ShareIdRow));
  return revoked.length === 0
    ? []
    : yield* fetchShares(
        sql.in(
          "s.id",
          revoked.map(({ id }) => id),
        ),
      );
});

/**
 * Ends all access to a deleted organisation, project or server: its memberships, token grants,
 * invites and shares. An invite that also joins other places ends whole.
 */
export const endAccess = Effect.fn("Shares.endAccess")(function* (
  place: {
    readonly scope: Access.TenantScope;
    readonly id: Ids.OrgId | Ids.ProjectId | Ids.UnitId;
  },
  by: { readonly actor: Access.Actor; readonly org: Ids.OrgId },
) {
  const sql = yield* WriteSql;
  const now = yield* Clock.currentTimeMillis;
  const { id, scope } = place;
  const isOrg = id === by.org;
  yield* sql`DELETE FROM membership WHERE scope = ${scope}`;
  yield* sql`DELETE FROM token_grant WHERE scope = ${scope}`;
  const joins = isOrg
    ? sql`organisation_id = ${id}`
    : sql`(scope = ${scope} OR ${scope} IN (SELECT value FROM json_each(additional_scopes_json)))`;
  yield* sql`
    UPDATE invite SET withdrawn_at = ${now}
    WHERE used_at IS NULL AND withdrawn_at IS NULL AND ${joins}
  `;
  const shares = yield* revokeShares(
    isOrg
      ? sql`(source_organisation_id = ${id} OR receiving_organisation_id = ${id})`
      : sql`scope = ${scope}`,
  );
  const parties = shares.flatMap((s) => [s.sourceOrganisationId, s.receivingOrganisationId]);
  const rights = yield* Effect.forEach(
    Arr.dedupe(parties).filter((org) => org !== by.org),
    (org) => rightsChanged({ scope: Access.orgScope(org), resourceId: null }),
    { concurrency: 1 },
  );
  const filed = yield* fileShares({
    shares,
    actor: by.actor,
    acting: by.org,
    because: isOrg ? "organisation_deleted" : "server_deleted",
  });
  return [yield* rightsChanged({ scope, resourceId: id }), ...rights, ...filed];
});

/** A share that started or ended, and what tells both organisations. */
const changed = Effect.fn("Shares.changed")(function* (
  share: typeof ShareRow.Type,
  actor: PrincipalLoader.Actor,
) {
  const receiver = Access.orgScope(share.receivingOrganisationId);
  return [
    yield* rightsChanged({ scope: share.scope, resourceId: share.id }),
    yield* rightsChanged({ scope: receiver, resourceId: share.id }),
    ...(yield* fileShares({ shares: [share], actor: PrincipalLoader.actorKey(actor) })),
  ];
});

const UnlinkedRow = Schema.Struct({ id: Ids.UnitId, revision: Schema.Int });

/**
 * Takes the receiver's servers off the start order of a server no longer shared with it: kept, the
 * link would name a server they cannot see, and keep its owner from deleting it.
 */
const unlink = Effect.fn("Shares.unlink")(function* (share: typeof ShareRow.Type) {
  const sql = yield* WriteSql;
  const now = yield* Clock.currentTimeMillis;
  const units = yield* sql`
    DELETE FROM unit_dependency
    WHERE 'unit:' || starts_after_unit_id = ${share.scope} AND unit_id IN (
      SELECT u.id FROM unit u JOIN project p ON p.id = u.project_id
      WHERE p.organisation_id = ${share.receivingOrganisationId}
    )
    RETURNING unit_id AS id
  `.pipe(Rows.ids);
  if (units.length === 0) return [];
  const which = sql.in(
    "id",
    units.map(({ id }) => id),
  );
  const bumped = yield* sql`
    UPDATE unit SET revision = revision + 1, updated_at = ${now} WHERE ${which}
    RETURNING id, revision
  `.pipe(Rows.all(UnlinkedRow));
  return bumped.map(({ id, revision }) =>
    resourceChanged({ scope: Access.unitScope(id), resourceId: id, revision, kind: "unit", now }),
  );
});

/** Lets servers of another organisation start after a server of this one. */
/** Takes `shares.manage` on the server and on the organisation that receives it. */
export const create = (principal: Principal, { receivingOrgId, scope }: Access.ShareCreate) =>
  Authorizer.use((authorizer) =>
    authorizer.run(
      principal,
      "share.create",
      { scope },
      Effect.fn("Shares.create")(function* ({ actor }) {
        const sql = yield* WriteSql;
        const place = (yield* PrincipalLoader.resolvePlaces([scope])).get(scope);
        if (place === undefined || place.kind === "node") {
          return yield* NotFound.make({ resource: scope });
        }
        if (place.org === receivingOrgId) {
          return yield* Invalid.make({
            code: "invalid_share",
            detail: "It already belongs to that organisation.",
          });
        }
        const id = yield* Ids.make("shr");
        yield* sql`
        INSERT INTO share
          (id, source_organisation_id, scope, receiving_organisation_id, created_at)
        VALUES (${id}, ${place.org}, ${scope}, ${receivingOrgId},
          ${yield* Clock.currentTimeMillis})
      `.pipe(Writes.orTaken("This server is already shared with that organisation."));
        const share = yield* Effect.flatMap(
          fetchShares(sql`s.id = ${id}`),
          Rows.firstOr(() => NotFound.make({ resource: scope })),
        );
        return { result: share, events: yield* changed(share, actor) };
      }),
      {
        additionalChecks: [
          { action: "share.create", targets: { scope: Access.orgScope(receivingOrgId) } },
        ],
      },
    ),
  );

/** Takes `shares.manage` on either side. */
export const revoke = (principal: Principal, id: Ids.ShareId) =>
  Authorizer.use((authorizer) =>
    authorizer.run(
      principal,
      "share.revoke",
      { resource: id },
      Effect.fn("Shares.revokeOne")(function* ({ actor }) {
        const sql = yield* WriteSql;
        // A server that started without the shared one stops waiting for it: its alert ends.
        const [[share], alerts] = yield* EndedAlerts.during(revokeShares(sql`id = ${id}`));
        if (share === undefined) return yield* NotFound.make({ resource: id });
        const events = yield* changed(share, actor);
        return { result: undefined, events: [...events, ...alerts, ...(yield* unlink(share))] };
      }),
    ),
  );

export const list = (principal: Principal, org: Ids.OrgId) =>
  Authorizer.use((authorizer) =>
    authorizer.read(
      principal,
      Effect.fn("Shares.list")(function* (viewer) {
        const sql = yield* ReadSql;
        yield* viewer.require("share.list", { org });
        const live = yield* fetchShares(sql`s.revoked_at IS NULL`);
        return {
          outgoing: live.filter((share) => share.sourceOrganisationId === org),
          incoming: live.filter((share) => share.receivingOrganisationId === org),
        };
      }),
    ),
  );
