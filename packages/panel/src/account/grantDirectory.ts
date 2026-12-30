import { Access, Ids, type Permissions } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import type { Component, Query } from "effect/ui";

import {
  BUILT_IN_ROLES,
  inRoleOrder,
  NODE_BUILT_IN_ROLES,
  NODE_HOME,
  type RoleCatalog,
  roleNameOf,
} from "../access/accessRoles.ts";
import { AccessHome, type ListRoles } from "../access/accountOrgNodeApi.ts";
import { placesOf } from "../access/grantScopes.ts";
import { type AccessAnswers, gateOf } from "../api/accessGates.ts";
import type { GetFleet } from "../api/queries.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import type { GetMe } from "../api/session.ts";
import { type CheckAccess } from "../api/sharedQueries.ts";
import { Problem, problemOf } from "../ui/problem.ts";

const placeBase = {
  scope: Access.Scope,
  label: Schema.String,
  within: Schema.Array(Access.Scope),
};

const PlaceSchema = Schema.Union([
  Schema.Struct({ ...placeBase, kind: Schema.Literal("node"), org: Schema.Null }),
  Schema.Struct({
    ...placeBase,
    kind: Schema.Literals(["org", "project", "unit"]),
    org: Ids.OrgId,
  }),
]);

const ListedRole = Schema.Struct({
  id: Ids.RoleId,
  name: Schema.String,
  permissions: Schema.Array(Access.Permission),
});

export const GrantDirectory = Schema.Struct({
  places: Schema.Array(PlaceSchema),
  roles: Schema.Array(Schema.Struct({ home: AccessHome, roles: Schema.Array(ListedRole) })),
  rolesLoading: Schema.Boolean,
  complete: Schema.Boolean,
  problem: Schema.NullOr(Problem),
});
export type GrantDirectory = typeof GrantDirectory.Type;

type Me = Query.Result<typeof GetMe>;
type Fleets = Component.KeyedResults<typeof GetFleet>;
type Roles = Component.KeyedResults<typeof ListRoles>;

const orgsOf = (me: Me) => retainedQueryValue(me)?.organisations ?? [];

export const fleetArgsOf = (me: Me) => orgsOf(me).map(({ id }) => ({ params: { orgId: id } }));

const roleListCheck = (home: AccessHome): Access.Check => ({
  action: "role.list",
  targets: home === NODE_HOME ? { scope: NODE_HOME } : { org: home },
});

const homesOf = (me: Me): ReadonlyArray<AccessHome> => [
  ...((retainedQueryValue(me)?.node.length ?? 0) > 0 ? [NODE_HOME] : []),
  ...orgsOf(me).map(({ id }) => id),
];

export const roleCheckArgsOf = (me: Me) => {
  const checks = homesOf(me).map(roleListCheck);
  return checks.length === 0 ? undefined : { checks };
};

export const roleArgsOf = (me: Me, answers: Query.Result<typeof CheckAccess>) =>
  homesOf(me)
    .filter((home) => gateOf(answers, roleListCheck(home)).allowed)
    .map((home) => ({ home }));

const pending = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
  AsyncResult.isInitial(result);

export const grantDirectoryOf = (reads: {
  readonly me: Me;
  readonly fleets: Fleets;
  readonly roleGates: AccessAnswers;
  readonly roles: Roles;
}): GrantDirectory => {
  const { me, fleets, roleGates, roles } = reads;
  const projects = fleets.flatMap(({ result }) => retainedQueryValue(result)?.projects ?? []);
  const homes = homesOf(me);
  const lists: ReadonlyArray<AsyncResult.AsyncResult<unknown, unknown>> = [
    me,
    ...fleets.map(({ result }) => result),
  ];
  const failed = lists.find((result) => {
    if (!AsyncResult.isFailure(result)) return false;
    return problemOf(result.cause).status !== 404;
  });
  const settled = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
    !pending(result) && !result.waiting;
  return {
    places: placesOf(
      orgsOf(me),
      (org) => projects.flatMap(({ project }) => (project.organisationId === org ? [project] : [])),
      (id) => projects.find(({ project }) => project.id === id)?.units ?? [],
      homes.includes(NODE_HOME),
    ),
    roles: roles.flatMap(({ args, result }) => {
      const list = retainedQueryValue(result);
      return list === null
        ? []
        : [
            {
              home: args.home,
              roles: list.roles.map(({ id, name, permissions }) => ({ id, name, permissions })),
            },
          ];
    }),
    rolesLoading:
      lists.some(pending) ||
      homes.some((home) => gateOf(roleGates, roleListCheck(home)).state === "checking") ||
      roles.some(({ result }) => pending(result)),
    complete: failed === undefined && lists.every(settled),
    problem: failed !== undefined && AsyncResult.isFailure(failed) ? problemOf(failed.cause) : null,
  };
};

const homeOf = ({ places }: GrantDirectory, scope: string): AccessHome | null => {
  if (scope === NODE_HOME) return NODE_HOME;
  return places.find((place) => place.scope === scope)?.org ?? null;
};

const listedOn = (directory: GrantDirectory, scope: string) => {
  const home = homeOf(directory, scope);
  return directory.roles.find((each) => each.home === home)?.roles ?? [];
};

const BUILT_IN = [...BUILT_IN_ROLES, ...NODE_BUILT_IN_ROLES];

const isBuiltIn = (id: string) => BUILT_IN.some((role) => role.id === id);

export const rolesOn = (directory: GrantDirectory, scope: string) => {
  const home = homeOf(directory, scope);
  if (home === null) return [];
  const catalog: RoleCatalog = home === NODE_HOME ? "node" : "org";
  const custom = listedOn(directory, scope).filter(({ id }) => !isBuiltIn(id));
  const builtIn = catalog === "node" ? [...NODE_BUILT_IN_ROLES, ...BUILT_IN_ROLES] : BUILT_IN_ROLES;
  return inRoleOrder([...builtIn, ...custom], catalog);
};

export const roleNameOn = (directory: GrantDirectory, scope: string, role: string) =>
  roleNameOf(listedOn(directory, scope), role);

export const permissionsOfRoleIn =
  (directory: GrantDirectory) =>
  (scope: string, role: string): ReadonlySet<Permissions.PermissionId> | undefined => {
    const found = [...listedOn(directory, scope), ...BUILT_IN].find(({ id }) => id === role);
    return found === undefined ? undefined : new Set(found.permissions);
  };

export const isPlaced = (directory: GrantDirectory, scope: string) =>
  scope === NODE_HOME ||
  directory.complete ||
  directory.places.some((place) => place.scope === scope);
