import { Access, Ids, Permissions } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, Invalid, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { Authorizer, rightsChanged } from "./Authorizer.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";
import type { Principal } from "./PrincipalLoader.ts";
import * as Writes from "./Writes.ts";
import { type Home, homeColumn } from "./Writes.ts";

interface RoleInput {
  readonly name: string;
  readonly permissions: ReadonlyArray<Access.Permission>;
}

const RoleRow = Schema.Struct({
  id: Ids.RoleId,
  organisationId: Schema.NullOr(Ids.OrgId),
  name: Schema.String,
  permissions: PrincipalLoader.StoredPermissions,
  revision: Schema.Int,
});

/** The built-in roles an organisation can use: those that hold nothing of the node. */
const TENANT_BUILT_INS = Access.BUILT_IN_ROLES.filter(
  (role) => !role.permissions.some((id) => Permissions.NODE_ONLY.has(id)),
);

const BUILT_IN_ORDER = Access.BUILT_IN_ROLES.map((role) => role.id).toReversed();

/** Built-in roles as the catalog lists them, then the home's own as they were made. */
const builtInFirst = Order.mapInput(
  Order.Number,
  (role: { readonly id: Ids.RoleId }) => -BUILT_IN_ORDER.indexOf(role.id),
);

const refuseBuiltIn = (role: Ids.RoleId) =>
  PrincipalLoader.isBuiltIn(role)
    ? Conflict.make({
        code: "built_in_role",
        detail: "Built-in roles cannot be edited or deleted. Duplicate the role instead.",
      })
    : Effect.void;

const fetchAll = Effect.fn("Roles.fetchAll")(function* (homes: ReadonlyArray<Home>) {
  const sql = yield* ReadSql;
  const tenantBuiltIns = new Set(TENANT_BUILT_INS.map((role) => role.id));
  const rows = yield* sql`
    SELECT id, organisation_id AS organisationId, name, permissions_json AS permissions, revision
    FROM role
    WHERE deleted_at IS NULL
      AND (organisation_id IS NULL OR ${sql.in("organisation_id", homes)})
    ORDER BY created_at, id
  `.pipe(Rows.all(RoleRow));
  const held = yield* Effect.flatMap(Clock.currentTimeMillis, PrincipalLoader.roleHolders);
  const places = yield* PrincipalLoader.resolvePlaces(held.map((holder) => holder.scope));
  const homeAt = (scope: string) => {
    const place = places.get(scope);
    return place?.kind === "node" ? Access.NODE_SCOPE : place?.org;
  };
  return homes.map((home) => {
    const here = held.filter(({ counts, scope }) => counts && homeAt(scope) === home);
    const own = rows.filter(
      ({ id, organisationId }) =>
        organisationId === homeColumn(home) ||
        (home !== Access.NODE_SCOPE && tenantBuiltIns.has(id)),
    );
    const roles = Arr.sort(own, builtInFirst).map((row): Access.Role => ({
      ...row,
      permissions: Permissions.sorted(Permissions.closed(row.permissions)),
      builtIn: PrincipalLoader.isBuiltIn(row.id),
      holders: here.filter((holder) => holder.roleId === row.id).length,
    }));
    return { home, roles };
  });
});

const fetch = (home: Home) =>
  Effect.map(fetchAll([home]), (homes) => homes.flatMap(({ roles }) => roles));

const fetchOne = Effect.fn("Roles.fetchOne")(function* (home: Home, id: Ids.RoleId) {
  const role = (yield* fetch(home)).find((each) => each.id === id);
  return role ?? (yield* NotFound.make({ resource: id }));
});

/** What a role of `home` is stored with: each permission with all it includes. */
const permissionsIn = Effect.fn("Roles.permissionsIn")(function* (home: Home, input: RoleInput) {
  const held = Permissions.sorted(Permissions.closed(input.permissions));
  const ofNode = held.filter((id) => Permissions.NODE_ONLY.has(id));
  if (home !== Access.NODE_SCOPE && ofNode.length > 0) {
    return yield* Invalid.make({
      code: "invalid_role",
      detail: `A role of an organisation cannot hold a permission of the node: ${ofNode.join(", ")}. Create it among the node's roles instead.`,
      pointer: "/permissions",
    });
  }
  return held;
});

const encodePermissions = Schema.encodeEffect(PrincipalLoader.StoredPermissions);

/** Runs a write of a role called `name`, which may be neither another's nor a built-in's. */
const named = <A, E, R>(home: Home, name: string, write: Effect.Effect<A, E, R>) => {
  const detail = `${name} already exists.`;
  return home !== Access.NODE_SCOPE && TENANT_BUILT_INS.some((role) => role.name === name)
    ? Conflict.make({ code: "already_exists", detail })
    : write.pipe(Writes.orTaken(detail));
};

const insert = Effect.fn("Roles.insert")(function* (
  home: Home,
  input: RoleInput,
  actor: PrincipalLoader.Actor,
) {
  const sql = yield* WriteSql;
  const permissions = yield* permissionsIn(home, input);
  const id = yield* Ids.make("rol");
  const now = yield* Clock.currentTimeMillis;
  yield* named(
    home,
    input.name,
    sql`
      INSERT INTO role (id, organisation_id, name, permissions_json, created_at, updated_at)
      VALUES (${id}, ${homeColumn(home)}, ${input.name},
        ${yield* Effect.orDie(encodePermissions(permissions))}, ${now}, ${now})
    `,
  );
  const filed = yield* Writes.file({
    home,
    actor: PrincipalLoader.actorKey(actor),
    verb: "access.role.created",
    detail: { roleId: id, role: input.name, permissions: permissions.join(" ") },
  });
  return { result: yield* fetchOne(home, id), events: [filed] };
});

const PersonRow = Schema.Struct({ person: Ids.PersonId });

/** An organisation's roles, or the node's own: `home` says whose. */
export const Roles = Effect.gen(function* () {
  const authorizer = yield* Authorizer;

  /** The roles that can be held in `home`, with how many hold each there. */
  const list = (principal: Principal, home: Home) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(viewer.require("role.list", Writes.targetOf(home)), fetch(home)),
    );

  /** The roles of each of `homes` whose roles the caller may list. */
  const listOf = (principal: Principal, homes: ReadonlyArray<Home>) =>
    authorizer.read(
      principal,
      Effect.fn("Roles.listOf")(function* (viewer) {
        const scopeOf = (home: Home) =>
          home === Access.NODE_SCOPE ? Access.NODE_SCOPE : Access.orgScope(home);
        const listed = yield* viewer.allowedOn("role.list", homes.map(scopeOf));
        return yield* fetchAll(Arr.dedupe(homes).filter((home) => listed.has(scopeOf(home))));
      }),
    );

  const create = (principal: Principal, home: Home, input: RoleInput) =>
    authorizer.run(principal, "role.create", Writes.targetOf(home), ({ actor }) =>
      insert(home, input, actor),
    );

  const duplicate = (principal: Principal, home: Home, source: Ids.RoleId, name: string) =>
    authorizer.run(principal, "role.create", Writes.targetOf(home), ({ actor }) =>
      Effect.flatMap(fetchOne(home, source), ({ permissions }) =>
        insert(home, { name, permissions }, actor),
      ),
    );

  const update = Effect.fn("Roles.update")(function* (
    principal: Principal,
    home: Home,
    role: Ids.RoleId,
    input: RoleInput & { readonly revision: number },
  ) {
    yield* refuseBuiltIn(role);
    const permissions = yield* permissionsIn(home, input);
    return yield* authorizer.run(
      principal,
      "role.update",
      { ...Writes.targetOf(home), role, permissions },
      Effect.fn("Roles.save")(function* ({ actor }) {
        const sql = yield* WriteSql;
        const before = yield* fetchOne(home, role);
        if (before.revision !== input.revision) return yield* Writes.stale(role, input.revision);
        const update = sql`
          UPDATE role SET name = ${input.name},
            permissions_json = ${yield* Effect.orDie(encodePermissions(permissions))},
            revision = revision + 1, updated_at = ${yield* Clock.currentTimeMillis}
          WHERE id = ${role}
        `;
        yield* Writes.keepingAdmin(named(home, input.name, update));
        const holders =
          home === Access.NODE_SCOPE
            ? yield* sql`
                SELECT DISTINCT person_id AS person FROM membership WHERE role_id = ${role}
              `.pipe(Rows.all(PersonRow))
            : [];
        const rights = yield* Effect.forEach(
          [Writes.homeScope(home), ...holders.map(({ person }) => `person:${person}` as const)],
          (scope) => rightsChanged({ scope, resourceId: role }),
          { concurrency: 1 },
        );
        const filed = yield* Writes.file({
          home,
          actor: PrincipalLoader.actorKey(actor),
          verb: "access.role.updated",
          detail: {
            roleId: role,
            role: input.name,
            added: Arr.difference(permissions, before.permissions).join(" "),
            removed: Arr.difference(before.permissions, permissions).join(" "),
          },
        });
        return { result: yield* fetchOne(home, role), events: [...rights, filed] };
      }),
    );
  });

  /** Refuses a role that anyone, a token or a pending invite still holds. */
  const remove = Effect.fn("Roles.delete")(function* (
    principal: Principal,
    home: Home,
    role: Ids.RoleId,
  ) {
    yield* refuseBuiltIn(role);
    yield* authorizer.run(
      principal,
      "role.delete",
      { ...Writes.targetOf(home), role },
      Effect.fn("Roles.retire")(function* ({ actor }) {
        const sql = yield* WriteSql;
        const { holders, name } = yield* fetchOne(home, role);
        if (holders > 0) {
          return yield* Conflict.make({
            code: "role_in_use",
            detail: `This role is still assigned (${holders}). Remove those assignments first.`,
          });
        }
        const now = yield* Clock.currentTimeMillis;
        yield* sql`UPDATE role SET deleted_at = ${now}, updated_at = ${now} WHERE id = ${role}`;
        const rights = yield* rightsChanged({ scope: Writes.homeScope(home), resourceId: role });
        const filed = yield* Writes.file({
          home,
          actor: PrincipalLoader.actorKey(actor),
          verb: "access.role.deleted",
          detail: { roleId: role, role: name },
        });
        return { result: undefined, events: [rights, filed] };
      }),
    );
  });

  return { list, listOf, create, duplicate, update, delete: remove };
});
