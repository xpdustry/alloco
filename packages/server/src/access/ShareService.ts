import { Access, Ids } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { type Statement } from "effect/sql";

import * as EndedAlerts from "#store/EndedAlerts.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound, Conflict, Invalid } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { type Forbidden } from "./AccessErrors.ts";
import {
  Authorizer,
  type ReadFailure,
  type RunFailure,
  type Seen,
  rightsChanged,
} from "./Authorizer.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";
import * as ShareHistory from "./ShareHistory.ts";

interface Shared {
  readonly outgoing: ReadonlyArray<Access.Share>;
  readonly incoming: ReadonlyArray<Access.Share>;
}

interface Shape {
  /**
   * Shares a unit with another organisation so its units can depend on it. Requires `shares.manage`
   * on both the unit and the receiving organisation.
   */
  readonly create: (
    principal: PrincipalLoader.Principal,
    input: Access.ShareCreate,
  ) => Effect.Effect<Access.Share, RunFailure<Invalid | Conflict>>;
  /** Revokes a share; requires `shares.manage` on either the shared unit or the receiving organisation. */
  readonly revoke: (
    principal: PrincipalLoader.Principal,
    share: Ids.ShareId,
  ) => Effect.Effect<void, RunFailure<NotFound>>;
  readonly list: (
    principal: PrincipalLoader.Principal,
    org: Ids.OrgId,
  ) => Effect.Effect<Seen<Shared>, ReadFailure<Forbidden | NotFound>>;
}

export class Shares extends Context.Service<Shares, Shape>()("alloco/access/Shares") {}

const ShareRow = Schema.Struct({
  id: Ids.ShareId,
  source_organisation_id: Ids.OrgId,
  source_organisation_name: Schema.String,
  scope: Access.Share.fields.scope,
  name: Schema.String,
  receiving_organisation_id: Ids.OrgId,
  created_at: Schema.Int,
  revoked_at: Schema.NullOr(Schema.Int),
});

const shareOf = (row: typeof ShareRow.Type): Access.Share => ({
  id: row.id,
  sourceOrganisationId: row.source_organisation_id,
  sourceOrganisationName: row.source_organisation_name,
  scope: row.scope,
  name: row.name,
  receivingOrganisationId: row.receiving_organisation_id,
  createdAt: DateTime.makeUnsafe(row.created_at),
  revokedAt: row.revoked_at === null ? null : DateTime.makeUnsafe(row.revoked_at),
});

const fetchShares = (where: Statement.Fragment) =>
  ReadSql.use(
    (sql) => sql`
      SELECT s.id, s.source_organisation_id, o.name AS source_organisation_name, s.scope, u.name,
        s.receiving_organisation_id, s.created_at, s.revoked_at
      FROM share s
      JOIN organisation o ON o.id = s.source_organisation_id
      JOIN unit u ON s.scope = 'unit:' || u.id
      WHERE ${where} ORDER BY s.created_at, s.id
    `,
  ).pipe(Rows.all(ShareRow), Effect.map(Arr.map(shareOf)));

/** The share as it now is, and what tells both organisations. */
const changed = Effect.fn("Shares.changed")(function* (
  id: Ids.ShareId,
  actor: PrincipalLoader.Actor,
  at: number,
) {
  const sql = yield* ReadSql;
  const [share] = yield* fetchShares(sql`s.id = ${id}`);
  if (share === undefined) return yield* Effect.die("a changed share returned no row");
  const rights = [
    yield* rightsChanged({ scope: share.scope, resourceId: id }),
    yield* rightsChanged({
      scope: Access.orgScope(share.receivingOrganisationId),
      resourceId: id,
    }),
  ];
  const filed = yield* ShareHistory.file({
    shares: [id],
    actor: PrincipalLoader.actorKey(actor),
    at,
  });
  return { result: share, events: [...rights, ...filed] };
});

const UnlinkedRow = Schema.Struct({ id: Ids.UnitId, revision: Schema.Int });

/**
 * Takes the receiver's servers off the start order of a server no longer shared with it, unless
 * another live share still gives it that server: kept, the link would name a server the receiver
 * cannot see, and keep its owner from deleting it. Each is told as an edit of its start order is.
 */
const unlink = Effect.fn("Shares.unlink")(function* (share: Access.Share, now: number) {
  const sql = yield* WriteSql;
  const receiver = share.receivingOrganisationId;
  const units = yield* sql`
    DELETE FROM unit_dependency
    WHERE 'unit:' || starts_after_unit_id = ${share.scope}
      AND unit_id IN (
        SELECT u.id FROM unit u JOIN project p ON p.id = u.project_id
        WHERE p.organisation_id = ${receiver}
      )
      AND NOT EXISTS (
        SELECT 1 FROM share s
        WHERE s.scope = ${share.scope} AND s.receiving_organisation_id = ${receiver}
          AND s.revoked_at IS NULL
      )
    RETURNING unit_id AS id
  `.pipe(Rows.ids, Effect.map(Arr.map((row) => row.id)));
  if (units.length === 0) return [];
  const bumped = yield* sql`
    UPDATE unit SET revision = revision + 1, updated_at = ${now}
    WHERE ${sql.in("id", units)}
    RETURNING id, revision
  `.pipe(Rows.all(UnlinkedRow));
  return Arr.map(bumped, (unit) =>
    resourceChanged({
      scope: Access.unitScope(unit.id),
      resourceId: unit.id,
      revision: unit.revision,
      kind: "unit",
      now,
    }),
  );
});

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;

  const create: Shape["create"] = (principal, input) =>
    authorizer.run(
      principal,
      "share.create",
      { scope: input.scope },
      Effect.fn("Shares.create")(function* (proof) {
        const sql = yield* WriteSql;
        const shared = proof.targets.scope;
        const receiver = input.receivingOrgId;
        const place = (yield* PrincipalLoader.resolvePlaces([shared])).get(shared);
        if (place === undefined || place.kind === "node") {
          return yield* NotFound.make({ resource: shared });
        }
        if (place.org === receiver) {
          return yield* Invalid.make({
            code: "invalid_share",
            detail: "It already belongs to that organisation.",
          });
        }
        const active = sql`s.scope = ${shared} AND s.receiving_organisation_id = ${receiver}
          AND s.revoked_at IS NULL`;
        if ((yield* fetchShares(active)).length > 0) {
          return yield* Conflict.make({
            code: "already_exists",
            detail: `${`${shared} with ${receiver}`} already exists.`,
          });
        }
        const id = yield* Ids.make("shr");
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          INSERT INTO share
            (id, source_organisation_id, scope, receiving_organisation_id, created_at)
          VALUES (${id}, ${place.org}, ${shared}, ${receiver}, ${now})
        `;
        return yield* changed(id, proof.actor, now);
      }),
      {
        additionalChecks: [
          { action: "share.create", targets: { scope: Access.orgScope(input.receivingOrgId) } },
        ],
      },
    );

  const revoke: Shape["revoke"] = (principal, share) =>
    authorizer.run(
      principal,
      "share.revoke",
      { resource: share },
      Effect.fn("Shares.revokeShare")(function* (proof) {
        const sql = yield* WriteSql;
        const { resource } = proof.targets;
        const now = yield* Clock.currentTimeMillis;
        // A server that started without the shared one stops waiting for it: its alert ends.
        const [, alerts] = yield* EndedAlerts.during(
          sql`
            UPDATE share SET revoked_at = ${now}
            WHERE id = ${resource} AND revoked_at IS NULL
            RETURNING id
          `.pipe(Rows.orNotFound(resource)),
        );
        const { result: revoked, events } = yield* changed(resource, proof.actor, now);
        const unlinked = yield* unlink(revoked, now);
        return { result: undefined, events: [...events, ...alerts, ...unlinked] };
      }),
    );

  const list: Shape["list"] = (principal, org) =>
    authorizer.read(
      principal,
      Effect.fn("Shares.list")(function* (viewer) {
        const sql = yield* ReadSql;
        yield* viewer.require("share.list", { org });
        const shared: Shared = {
          outgoing: yield* fetchShares(
            sql`s.source_organisation_id = ${org} AND s.revoked_at IS NULL`,
          ),
          incoming: yield* fetchShares(
            sql`s.receiving_organisation_id = ${org} AND s.revoked_at IS NULL`,
          ),
        };
        return shared;
      }),
    );

  return Shares.of({ create, revoke, list });
});

export const layer = Layer.effect(Shares, make);
