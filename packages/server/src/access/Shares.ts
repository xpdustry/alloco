import { Access, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { SqlClient, type Statement } from "effect/sql";

import * as EndedAlerts from "#events/EndedAlerts.ts";
import { NotFound, Conflict, Invalid } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

import {
  Authorizer,
  type ReadFailure,
  type RunFailure,
  type Seen,
  rightsChanged,
} from "./Authorizer.ts";
import { type Forbidden } from "./Errors.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";

interface Shared {
  readonly outgoing: ReadonlyArray<Access.Share>;
  readonly incoming: ReadonlyArray<Access.Share>;
}

interface Shape {
  /**
   * Shares a unit with another organisation so its units can depend on it. Requires `access:write`
   * on both the unit and the receiving organisation.
   */
  readonly create: (
    principal: PrincipalLoader.Principal,
    input: Access.ShareCreate,
  ) => Effect.Effect<Access.Share, RunFailure<Invalid | Conflict>>;
  /** Revokes a share; requires `access:write` on either the shared unit or the receiving organisation. */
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
const RevokedShareRow = Schema.Struct({
  id: Ids.ShareId,
  scope: Access.Scope,
  receiving_organisation_id: Ids.OrgId,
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
  SqlClient.SqlClient.use(
    (sql) => sql`
      SELECT s.id, s.source_organisation_id, o.name AS source_organisation_name, s.scope, u.name,
        s.receiving_organisation_id, s.created_at, s.revoked_at
      FROM share s
      JOIN organisation o ON o.id = s.source_organisation_id
      JOIN unit u ON s.scope = 'unit:' || u.id
      WHERE ${where} ORDER BY s.created_at, s.id
    `,
  ).pipe(Rows.all(ShareRow), Effect.map(Arr.map(shareOf)));

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;

  const create: Shape["create"] = (principal, input) =>
    authorizer.run(
      principal,
      "share.create",
      { scope: input.scope },
      Effect.fn("Shares.create")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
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
        const [share] = yield* fetchShares(sql`s.id = ${id}`);
        if (share === undefined) {
          return yield* Effect.die("an inserted share returned no row");
        }
        const sourceRights = [
          yield* rightsChanged({
            scope: shared,
            resourceId: id,
          }),
        ];
        const receiverRights = [
          yield* rightsChanged({
            scope: Access.orgScope(receiver),
            resourceId: id,
          }),
        ];
        return {
          result: share,
          events: [...sourceRights, ...receiverRights],
        };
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
        const sql = yield* SqlClient.SqlClient;
        const { resource } = proof.targets;
        const now = yield* Clock.currentTimeMillis;
        // A server that started without the shared one stops waiting for it: its alert ends.
        const [revoked, alerts] = yield* EndedAlerts.during(
          sql`
            UPDATE share SET revoked_at = ${now}
            WHERE id = ${resource} AND revoked_at IS NULL
            RETURNING id, scope, receiving_organisation_id
          `.pipe(Rows.oneOr(RevokedShareRow, () => NotFound.make({ resource }))),
        );
        const sourceRights = [
          yield* rightsChanged({
            scope: revoked.scope,
            resourceId: resource,
          }),
        ];
        const receiverRights = [
          yield* rightsChanged({
            scope: Access.orgScope(revoked.receiving_organisation_id),
            resourceId: resource,
          }),
        ];
        return { result: undefined, events: [...sourceRights, ...receiverRights, ...alerts] };
      }),
    );

  const list: Shape["list"] = (principal, org) =>
    authorizer.read(
      principal,
      Effect.fn("Shares.list")(function* (viewer) {
        const sql = yield* SqlClient.SqlClient;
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
