import { Access, Ids } from "@alloco/contract";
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

import {
  Authorizer,
  type ReadFailure,
  type RunFailure,
  type RunOptions,
  type Seen,
} from "./Authorizer.ts";
import { type Forbidden } from "./Errors.ts";
import * as PermissionMatrix from "./PermissionMatrix.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";

interface RoleInput {
  readonly name: string;
  readonly levels: Access.Levels;
}

interface Shape {
  /** Lists built-in roles and the organisation's custom roles with active holder counts. */
  readonly list: (
    principal: PrincipalLoader.Principal,
    org: Ids.OrgId,
  ) => Effect.Effect<Seen<ReadonlyArray<Access.Role>>, ReadFailure<Forbidden | NotFound>>;
  readonly create: (
    principal: PrincipalLoader.Principal,
    org: Ids.OrgId,
    input: RoleInput,
    options?: RunOptions,
  ) => Effect.Effect<Access.Role, RunFailure<Conflict | NotFound>>;
  /** Creates a custom copy of a built-in role or an existing role in `org`. */
  readonly duplicate: (
    principal: PrincipalLoader.Principal,
    org: Ids.OrgId,
    source: Ids.RoleId,
    name: string,
    options?: RunOptions,
  ) => Effect.Effect<Access.Role, RunFailure<Conflict | NotFound>>;
  /** Updates a custom role; the caller must cover the new levels on every scope where the role is held. */
  readonly update: (
    principal: PrincipalLoader.Principal,
    org: Ids.OrgId,
    role: Ids.RoleId,
    input: RoleInput & { readonly revision: number },
    options?: RunOptions,
  ) => Effect.Effect<Access.Role, RunFailure<Conflict | NotFound>>;
  /** Soft-deletes a custom role; fails with `Conflict` for built-in roles or roles still assigned. */
  readonly delete: (
    principal: PrincipalLoader.Principal,
    org: Ids.OrgId,
    role: Ids.RoleId,
    options?: RunOptions,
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

const isBuiltIn = (role: Ids.RoleId) => Arr.some(Access.BUILT_IN_ROLES, ({ id }) => id === role);

/** Built-in roles in `Access.BUILT_IN_ROLES` order, then the organisation's own by ID. */
const BUILT_IN_FIRST = Order.mapInput(Order.Number, (row: { readonly id: Ids.RoleId }) => {
  const index = Arr.findFirstIndex(Access.BUILT_IN_ROLES, ({ id }) => id === row.id);
  return Option.getOrElse(index, () => Access.BUILT_IN_ROLES.length);
});

const refuseBuiltIn = (role: Ids.RoleId) =>
  isBuiltIn(role)
    ? Effect.fail(
        Conflict.make({
          code: "built_in_role",
          detail: "Built-in roles cannot be edited or deleted. Duplicate the role instead.",
        }),
      )
    : Effect.void;

/** Matches the holder set `PrincipalLoader.heldOn` checks against (memberships, active tokens, pending invites). */
const heldRoles = (now: number) =>
  SqlClient.SqlClient.use(
    (sql) => sql`
      SELECT role_id, scope FROM memberships
      UNION ALL
      SELECT g.role_id, g.scope FROM token_grants g
      JOIN tokens t ON t.id = g.token_id AND t.revoked_at IS NULL
        AND (t.expires_at IS NULL OR t.expires_at > ${now})
      UNION ALL
      SELECT role_id, scope FROM invites
      WHERE used_at IS NULL AND withdrawn_at IS NULL AND expires_at > ${now}
    `,
  ).pipe(Rows.all(HeldRow));

const fetch = Effect.fn("Roles.fetch")(function* (org: Ids.OrgId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT id, organisation_id, name, revision, console_level, power_level, data_level,
      configuration_level, network_level, access_level
    FROM roles
    WHERE deleted_at IS NULL AND (organisation_id IS NULL OR organisation_id = ${org})
    ORDER BY organisation_id IS NOT NULL, id
  `.pipe(Rows.all(RoleRow));
  const now = yield* Clock.currentTimeMillis;
  const held = yield* heldRoles(now);
  const places = yield* PrincipalLoader.resolvePlaces(Arr.map(held, (holder) => holder.scope));
  return Arr.map(Arr.sort(rows, BUILT_IN_FIRST), (row): Access.Role => ({
    id: row.id,
    organisationId: row.organisation_id,
    name: row.name,
    levels: PrincipalLoader.levelsOf(row),
    builtIn: row.organisation_id === null,
    revision: row.revision,
    holders: Arr.filter(
      held,
      (holder) => holder.role_id === row.id && places.get(holder.scope)?.org === org,
    ).length,
  }));
});

const fetchOne = (org: Ids.OrgId, role: Ids.RoleId) =>
  Effect.flatMap(fetch(org), (roles) =>
    Rows.firstOr(() => NotFound.make({ resource: role }))(
      Arr.filter(roles, ({ id }) => id === role),
    ),
  );

const refuseTakenName = Effect.fn("Roles.refuseTakenName")(function* (
  org: Ids.OrgId,
  name: string,
  except: Ids.RoleId | null,
) {
  const sql = yield* SqlClient.SqlClient;
  const taken = yield* sql`
    SELECT id FROM roles
    WHERE name = ${name} AND deleted_at IS NULL AND id IS NOT ${except}
      AND (organisation_id IS NULL OR organisation_id = ${org})
  `.pipe(Rows.ids);
  if (taken.length > 0) {
    return yield* Conflict.make({ code: "already_exists", detail: `${name} already exists.` });
  }
});

const insert = Effect.fn("Roles.insert")(function* (org: Ids.OrgId, input: RoleInput) {
  const sql = yield* SqlClient.SqlClient;
  yield* refuseTakenName(org, input.name, null);
  const id = yield* Ids.make("rol");
  const now = yield* Clock.currentTimeMillis;
  const levels = PermissionMatrix.clampLevels(input.levels);
  yield* sql`
    INSERT INTO roles
      (id, organisation_id, name, console_level, power_level, data_level, configuration_level,
        network_level, access_level, created_at, updated_at)
    VALUES (${id}, ${org}, ${input.name}, ${levels.console}, ${levels.power}, ${levels.data},
      ${levels.config}, ${levels.network}, ${levels.access}, ${now}, ${now})
  `;
  const created = yield* fetchOne(org, id);
  return { result: created };
});

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;

  const list: Shape["list"] = (principal, org) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(viewer.require("role.list", { org }), fetch(org)),
    );

  const create: Shape["create"] = (principal, org, input, options) =>
    authorizer.run(
      principal,
      "role.create",
      { org },
      input,
      (proof) => insert(proof.targets.org, input),
      options,
    );

  const duplicate: Shape["duplicate"] = (principal, org, source, name, options) =>
    authorizer.run(
      principal,
      "role.create",
      { org },
      { source, name },
      Effect.fn("Roles.duplicate")(function* (proof) {
        const copied = yield* fetchOne(proof.targets.org, source);
        return yield* insert(proof.targets.org, { name, levels: copied.levels });
      }),
      options,
    );

  const update: Shape["update"] = (principal, org, role, input, options) =>
    Effect.andThen(
      refuseBuiltIn(role),
      authorizer.run(
        principal,
        "role.update",
        { org, role, levels: PermissionMatrix.clampLevels(input.levels) },
        { name: input.name, revision: input.revision },
        Effect.fn("Roles.update")(function* (proof) {
          const sql = yield* SqlClient.SqlClient;
          const { levels, org: owner, role: edited } = proof.targets;
          yield* refuseTakenName(owner, input.name, edited);
          const now = yield* Clock.currentTimeMillis;
          const expected = input.revision;
          const changed = yield* sql`
            UPDATE roles SET name = ${input.name}, console_level = ${levels.console},
              power_level = ${levels.power}, data_level = ${levels.data},
              configuration_level = ${levels.config}, network_level = ${levels.network},
              access_level = ${levels.access}, revision = revision + 1, updated_at = ${now}
            WHERE id = ${edited} AND organisation_id = ${owner} AND deleted_at IS NULL
              AND revision = ${expected}
            RETURNING id
          `.pipe(Rows.ids);
          if (changed.length === 0) {
            yield* fetchOne(owner, edited);
            return yield* Conflict.make({
              code: "stale_revision",
              detail: `${edited} changed since revision ${expected}. Reload and retry.`,
            });
          }
          const rights = yield* authorizer.invalidateAllowances({
            scope: Access.orgScope(owner),
            resourceId: edited,
          });
          return {
            result: yield* fetchOne(owner, edited),
            events: [rights],
          };
        }),
        options,
      ),
    );

  const remove: Shape["delete"] = (principal, org, role, options) =>
    Effect.andThen(
      refuseBuiltIn(role),
      authorizer.run(
        principal,
        "role.delete",
        { org, role },
        {},
        Effect.fn("Roles.delete")(function* (proof) {
          const sql = yield* SqlClient.SqlClient;
          const { org: owner, role: removed } = proof.targets;
          const now = yield* Clock.currentTimeMillis;
          const held = yield* heldRoles(now);
          const holders = Arr.filter(held, (holder) => holder.role_id === removed).length;
          if (holders > 0) {
            return yield* Conflict.make({
              code: "role_in_use",
              detail: `This role is still assigned (${holders}). Remove those assignments first.`,
            });
          }
          yield* sql`
            UPDATE roles SET deleted_at = ${now}, updated_at = ${now}
            WHERE id = ${removed} AND organisation_id = ${owner} AND deleted_at IS NULL
            RETURNING id
          `.pipe(Rows.orNotFound(removed));
          const rights = yield* authorizer.invalidateAllowances({
            scope: Access.orgScope(owner),
            resourceId: removed,
          });
          return { result: undefined, events: [rights] };
        }),
        options,
      ),
    );

  return Roles.of({ list, create, duplicate, update, delete: remove });
});

export const layer = Layer.effect(Roles, make);
