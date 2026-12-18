import { Access, Ids } from "@alloco/contract";
import { Permissions } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { NotFound, Conflict } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

import { append } from "./AccessHistory.ts";
import {
  Authorizer,
  type ReadFailure,
  rightsChanged,
  type RunFailure,
  type Seen,
} from "./Authorizer.ts";
import { type Forbidden } from "./Errors.ts";
import * as NodeAdmins from "./NodeAdmins.ts";
import * as PermissionMatrix from "./PermissionMatrix.ts";
import type { Place } from "./Places.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";
import type { RoleHome } from "./Targets.ts";

/** Whose roles: an organisation's, or the node's own. */
export type Home = Ids.OrgId | typeof Access.NODE_SCOPE;

interface RoleInput {
  readonly name: string;
  readonly levels: Access.Levels;
}

interface Shape {
  /**
   * Lists the roles that can be held in `home` with their active holder counts there: for an
   * organisation, its own and the built-in ones without a Node level; for the node, every
   * built-in role and the node's own.
   */
  readonly list: (
    principal: PrincipalLoader.Principal,
    home: Home,
  ) => Effect.Effect<Seen<ReadonlyArray<Access.Role>>, ReadFailure<Forbidden | NotFound>>;
  /** Creates a custom role; only one of the node's own keeps a Node level. */
  readonly create: (
    principal: PrincipalLoader.Principal,
    home: Home,
    input: RoleInput,
  ) => Effect.Effect<Access.Role, RunFailure<Conflict | NotFound>>;
  /** Creates a custom copy of a role listed in `home`. */
  readonly duplicate: (
    principal: PrincipalLoader.Principal,
    home: Home,
    source: Ids.RoleId,
    name: string,
  ) => Effect.Effect<Access.Role, RunFailure<Conflict | NotFound>>;
  /** Updates a custom role; the caller must cover the new levels on every scope where the role is held. */
  readonly update: (
    principal: PrincipalLoader.Principal,
    home: Home,
    role: Ids.RoleId,
    input: RoleInput & { readonly revision: number },
  ) => Effect.Effect<Access.Role, RunFailure<Conflict | NotFound>>;
  /** Soft-deletes a custom role; fails with `Conflict` for built-in roles or roles still assigned. */
  readonly delete: (
    principal: PrincipalLoader.Principal,
    home: Home,
    role: Ids.RoleId,
  ) => Effect.Effect<void, RunFailure<Conflict | NotFound>>;
}

export class Roles extends Context.Service<Roles, Shape>()("alloco/access/Roles") {}

const RoleRow = Schema.Struct({
  id: Ids.RoleId,
  organisation_id: Schema.NullOr(Ids.OrgId),
  name: Schema.String,
  revision: Schema.Int,
  ...PrincipalLoader.LEVEL_COLUMNS,
});
const HeldRow = Schema.Struct({ role_id: Ids.RoleId, scope: Access.Scope });
const HolderPersonRow = Schema.Struct({ person_id: Ids.PersonId });

const TENANT_BUILT_INS = Arr.map(
  Arr.filter(Access.BUILT_IN_ROLES, (role) => role.levels.node === "none"),
  (role) => role.id,
);

/** Built-in roles in `Access.BUILT_IN_ROLES` order, then the home's own as they were made. */
const BUILT_IN_FIRST = Order.mapInput(Order.Number, (row: { readonly id: Ids.RoleId }) => {
  const index = Arr.findFirstIndex(Access.BUILT_IN_ROLES, ({ id }) => id === row.id);
  return Option.getOrElse(index, () => Access.BUILT_IN_ROLES.length);
});

const refuseBuiltIn = (role: Ids.RoleId) =>
  PrincipalLoader.isBuiltIn(role)
    ? Effect.fail(
        Conflict.make({
          code: "built_in_role",
          detail: "Built-in roles cannot be edited or deleted. Duplicate the role instead.",
        }),
      )
    : Effect.void;

export const targetOf = (home: Home): RoleHome =>
  home === Access.NODE_SCOPE ? { scope: Access.NODE_SCOPE } : { org: home };

const homeOf = (targets: RoleHome): Home => ("org" in targets ? targets.org : Access.NODE_SCOPE);

const scopeOf = (home: Home): Access.Scope =>
  home === Access.NODE_SCOPE ? Access.NODE_SCOPE : Access.orgScope(home);

/** The roles `home` lists: what `PrincipalLoader.usableOn` lets be held there. */
const listedIn = (sql: SqlClient.SqlClient, home: Home) =>
  home === Access.NODE_SCOPE
    ? sql`organisation_id IS NULL`
    : sql`(organisation_id = ${home} OR ${sql.in("id", TENANT_BUILT_INS)})`;

/** The roles `home` owns and may edit. */
const ownedBy = (sql: SqlClient.SqlClient, home: Home) =>
  home === Access.NODE_SCOPE ? sql`organisation_id IS NULL` : sql`organisation_id = ${home}`;

/** Matches the holder set `PrincipalLoader.heldOn` checks against (memberships, active tokens, pending invites). */
const heldRoles = (now: number) =>
  SqlClient.SqlClient.use(
    (sql) => sql`
      SELECT role_id, scope FROM membership
      UNION ALL
      SELECT g.role_id, g.scope FROM token_grant g
      JOIN token t ON t.id = g.token_id AND t.revoked_at IS NULL
        AND (t.expires_at IS NULL OR t.expires_at > ${now})
      WHERE g.role_id IS NOT NULL
      UNION ALL
      SELECT role_id, scope FROM invite
      WHERE used_at IS NULL AND withdrawn_at IS NULL AND expires_at > ${now}
    `,
  ).pipe(Rows.all(HeldRow));

const heldIn = (place: Place | undefined, home: Home) => {
  if (place === undefined) return false;
  return place.kind === "node" ? home === Access.NODE_SCOPE : place.org === home;
};

const fetch = Effect.fn("Roles.fetch")(function* (home: Home) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT id, organisation_id, name, revision, ${sql.literal(PrincipalLoader.levelColumns("role"))}
    FROM role
    WHERE deleted_at IS NULL AND ${listedIn(sql, home)}
    ORDER BY created_at, id
  `.pipe(Rows.all(RoleRow));
  const now = yield* Clock.currentTimeMillis;
  const held = yield* heldRoles(now);
  const places = yield* PrincipalLoader.resolvePlaces(Arr.map(held, (holder) => holder.scope));
  return Arr.map(Arr.sort(rows, BUILT_IN_FIRST), (row): Access.Role => {
    const levels = PrincipalLoader.levelsOf(row);
    return {
      id: row.id,
      organisationId: row.organisation_id,
      name: row.name,
      levels,
      permissions: Permissions.sorted(PermissionMatrix.permissionsOf(levels)),
      builtIn: PrincipalLoader.isBuiltIn(row.id),
      revision: row.revision,
      holders: Arr.filter(
        held,
        (holder) => holder.role_id === row.id && heldIn(places.get(holder.scope), home),
      ).length,
    };
  });
});

const fetchOne = (home: Home, role: Ids.RoleId) =>
  Effect.flatMap(fetch(home), (roles) =>
    Rows.firstOr(() => NotFound.make({ resource: role }))(
      Arr.filter(roles, ({ id }) => id === role),
    ),
  );

const refuseTakenName = Effect.fn("Roles.refuseTakenName")(function* (
  home: Home,
  name: string,
  except: Ids.RoleId | null,
) {
  const sql = yield* SqlClient.SqlClient;
  const taken = yield* sql`
    SELECT id FROM role
    WHERE name = ${name} AND deleted_at IS NULL AND id IS NOT ${except} AND ${listedIn(sql, home)}
  `.pipe(Rows.ids);
  if (taken.length > 0) {
    return yield* Conflict.make({ code: "already_exists", detail: `${name} already exists.` });
  }
});

/**
 * The levels a role of `home` keeps. Only the node's own hold a Node level or Access above
 * write, which decides nothing inside an organisation.
 */
const levelsIn = (home: Home, levels: Access.Levels): Access.Levels =>
  PermissionMatrix.clampLevels(
    home === Access.NODE_SCOPE
      ? levels
      : { ...levels, node: "none", access: levels.access === "full" ? "write" : levels.access },
  );

const insert = Effect.fn("Roles.insert")(function* (
  home: Home,
  input: RoleInput,
  actor: PrincipalLoader.Actor,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* refuseTakenName(home, input.name, null);
  const id = yield* Ids.make("rol");
  const now = yield* Clock.currentTimeMillis;
  const levels = levelsIn(home, input.levels);
  yield* sql`
    INSERT INTO role
      (id, organisation_id, name, console_level, power_level, data_level, configuration_level,
        network_level, access_level, node_level, created_at, updated_at)
    VALUES (${id}, ${home === Access.NODE_SCOPE ? null : home}, ${input.name}, ${levels.console},
      ${levels.power}, ${levels.data}, ${levels.config}, ${levels.network}, ${levels.access},
      ${levels.node}, ${now}, ${now})
  `;
  const created = yield* fetchOne(home, id);
  const filed = yield* append({
    home,
    at: now,
    actor: PrincipalLoader.actorKey(actor),
    verb: "access.role.created",
    detail: { roleId: id, role: created.name, ...levels },
  });
  return { result: created, events: [filed] };
});

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;

  const list: Shape["list"] = (principal, home) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(viewer.require("role.list", targetOf(home)), fetch(home)),
    );

  const create: Shape["create"] = (principal, home, input) =>
    authorizer.run(principal, "role.create", targetOf(home), (proof) =>
      insert(homeOf(proof.targets), input, proof.actor),
    );

  const duplicate: Shape["duplicate"] = (principal, home, source, name) =>
    authorizer.run(
      principal,
      "role.create",
      targetOf(home),
      Effect.fn("Roles.duplicate")(function* (proof) {
        const owner = homeOf(proof.targets);
        const copied = yield* fetchOne(owner, source);
        return yield* insert(owner, { name, levels: copied.levels }, proof.actor);
      }),
    );

  const update: Shape["update"] = (principal, home, role, input) =>
    Effect.andThen(
      refuseBuiltIn(role),
      authorizer.run(
        principal,
        "role.update",
        { ...targetOf(home), role, levels: levelsIn(home, input.levels) },
        Effect.fn("Roles.update")(function* (proof) {
          const sql = yield* SqlClient.SqlClient;
          const { levels, role: edited } = proof.targets;
          const owner = homeOf(proof.targets);
          yield* refuseTakenName(owner, input.name, edited);
          const now = yield* Clock.currentTimeMillis;
          const expected = input.revision;
          const changed = yield* NodeAdmins.kept(
            sql`
              UPDATE role SET name = ${input.name}, console_level = ${levels.console},
                power_level = ${levels.power}, data_level = ${levels.data},
                configuration_level = ${levels.config}, network_level = ${levels.network},
                access_level = ${levels.access}, node_level = ${levels.node},
                revision = revision + 1, updated_at = ${now}
              WHERE id = ${edited} AND ${ownedBy(sql, owner)} AND deleted_at IS NULL
                AND revision = ${expected}
              RETURNING id
            `.pipe(Rows.ids),
          );
          if (changed.length === 0) {
            yield* fetchOne(owner, edited);
            return yield* Conflict.make({
              code: "stale_revision",
              detail: `${edited} changed since revision ${expected}. Reload and retry.`,
            });
          }
          const rights = [yield* rightsChanged({ scope: scopeOf(owner), resourceId: edited })];
          if (owner === Access.NODE_SCOPE) {
            const people = yield* sql`
              SELECT DISTINCT person_id FROM membership WHERE role_id = ${edited}
            `.pipe(Rows.all(HolderPersonRow));
            for (const { person_id } of people) {
              const change = yield* rightsChanged({
                scope: `person:${person_id}`,
                resourceId: edited,
              });
              rights.push(change);
            }
          }
          const filed = yield* append({
            home: owner,
            at: now,
            actor: PrincipalLoader.actorKey(proof.actor),
            verb: "access.role.updated",
            detail: { roleId: edited, role: input.name, ...levels },
          });
          return { result: yield* fetchOne(owner, edited), events: [...rights, filed] };
        }),
      ),
    );

  const remove: Shape["delete"] = (principal, home, role) =>
    Effect.andThen(
      refuseBuiltIn(role),
      authorizer.run(
        principal,
        "role.delete",
        { ...targetOf(home), role },
        Effect.fn("Roles.delete")(function* (proof) {
          const sql = yield* SqlClient.SqlClient;
          const { role: removed } = proof.targets;
          const owner = homeOf(proof.targets);
          const now = yield* Clock.currentTimeMillis;
          const held = yield* heldRoles(now);
          const holders = Arr.filter(held, (holder) => holder.role_id === removed).length;
          if (holders > 0) {
            return yield* Conflict.make({
              code: "role_in_use",
              detail: `This role is still assigned (${holders}). Remove those assignments first.`,
            });
          }
          const deleted = yield* sql`
            UPDATE role SET deleted_at = ${now}, updated_at = ${now}
            WHERE id = ${removed} AND ${ownedBy(sql, owner)} AND deleted_at IS NULL
            RETURNING name
          `.pipe(
            Rows.oneOr(Schema.Struct({ name: Schema.String }), () =>
              NotFound.make({ resource: removed }),
            ),
          );
          const rights = yield* rightsChanged({ scope: scopeOf(owner), resourceId: removed });
          const filed = yield* append({
            home: owner,
            at: now,
            actor: PrincipalLoader.actorKey(proof.actor),
            verb: "access.role.deleted",
            detail: { roleId: removed, role: deleted.name },
          });
          return { result: undefined, events: [rights, filed] };
        }),
      ),
    );

  return Roles.of({ list, create, duplicate, update, delete: remove });
});

export const layer = Layer.effect(Roles, make);
