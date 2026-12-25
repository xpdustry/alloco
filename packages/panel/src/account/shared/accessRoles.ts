import { Access, BuiltInRoles, Ids, Permissions } from "@alloco/contract";

import { paths } from "../../navigation/routes.ts";
import type { SelectOption } from "../../ui/SelectField.ts";
import type { AccessHome } from "./accountOrgNodeApi.ts";

export const NODE_HOME: "node" = Access.NODE_SCOPE;

export type RoleCatalog = "node" | "org";

export const catalogOfHome = (home: AccessHome): RoleCatalog =>
  home === NODE_HOME ? "node" : "org";

export const rolePath = (home: AccessHome, role: Ids.RoleId | null) =>
  home === NODE_HOME ? paths.node("roles", role) : paths.organisation(home, "roles", role);

export const homeTargets = (home: AccessHome): Access.Targets =>
  home === NODE_HOME ? { scope: NODE_HOME } : { org: home };

export const homeScope = (home: AccessHome): Access.Scope =>
  home === NODE_HOME ? NODE_HOME : Access.orgScope(home);

type Permission = Permissions.PermissionId;

export const listedIn = (catalog: RoleCatalog) => (id: Permission) =>
  catalog === "node" || !Permissions.NODE_ONLY.has(id);

export const rebased = (
  base: ReadonlyArray<Permission>,
  draft: ReadonlyArray<Permission>,
  live: ReadonlyArray<Permission>,
): ReadonlyArray<Permission> => {
  const added = draft.filter((id) => !base.includes(id));
  const removed = base.filter((id) => !draft.includes(id));
  const kept = live.filter((id) => !removed.some((gone) => Permissions.closed([id]).has(gone)));
  return Permissions.sorted(Permissions.closed([...kept, ...added]));
};

export interface NamedRole {
  readonly id: Ids.RoleId;
  readonly name: string;
  readonly permissions: ReadonlyArray<Permission>;
}

interface BuiltInRole extends NamedRole {
  readonly summary: string;
}

const ROLE_SUMMARIES: Readonly<Record<BuiltInRoles.BuiltInRoleId, string>> = {
  [BuiltInRoles.OWNER_ROLE_ID]: "Manage servers, secrets and access. Run custom images and builds.",
  [BuiltInRoles.HOST_ROLE_ID]: "Manage servers, secrets and backups. Create servers from recipes.",
  [BuiltInRoles.MAINTAINER_ROLE_ID]:
    "Look after servers hosted for someone: settings, secrets, backups and access. Give it on their own project: settings and files can run code in its servers.",
  [BuiltInRoles.OPERATOR_ROLE_ID]:
    "Run servers, send console commands, edit files and create backups.",
  [BuiltInRoles.VIEWER_ROLE_ID]: "View status, logs, settings and members, and download files.",
  [BuiltInRoles.NODE_ADMIN_ROLE_ID]: "Full control of this node and all organisations.",
  [BuiltInRoles.NODE_OPERATOR_ROLE_ID]: "Manage organisations, budgets, ports and recipes.",
  [BuiltInRoles.NODE_VIEWER_ROLE_ID]: "Read-only view of node health, logs, and status.",
};

const withSummary = (role: BuiltInRoles.BuiltInRoleSpec): BuiltInRole => ({
  ...role,
  id: Ids.RoleId.make(role.id),
  summary: ROLE_SUMMARIES[role.id],
});

export const BUILT_IN_ROLES: ReadonlyArray<BuiltInRole> =
  BuiltInRoles.TENANT_ROLES.map(withSummary);

export const NODE_BUILT_IN_ROLES: ReadonlyArray<BuiltInRole> =
  BuiltInRoles.NODE_ROLES.map(withSummary);

export const builtInRolesOf = (catalog: RoleCatalog): ReadonlyArray<BuiltInRole> =>
  catalog === "node" ? NODE_BUILT_IN_ROLES : BUILT_IN_ROLES;

export const viewerRoleOf = (home: AccessHome) =>
  home === NODE_HOME ? Access.NODE_VIEWER_ROLE_ID : Access.VIEWER_ROLE_ID;

const ALL_BUILT_IN = [...BUILT_IN_ROLES, ...NODE_BUILT_IN_ROLES];

export const roleOf = (roles: ReadonlyArray<NamedRole>, id: string): NamedRole | undefined =>
  roles.find((role) => role.id === id) ?? ALL_BUILT_IN.find((role) => role.id === id);

const SERVER_SUMMARIES = new Map<string, string>([
  [BuiltInRoles.OWNER_ROLE_ID, "Manage this server, its settings, secrets, backups and access."],
  [BuiltInRoles.HOST_ROLE_ID, "Manage this server, its settings, secrets, backups and networking."],
  [
    BuiltInRoles.MAINTAINER_ROLE_ID,
    "Look after this server, its settings, secrets, backups and who has access.",
  ],
  [
    BuiltInRoles.OPERATOR_ROLE_ID,
    "Run this server, send console commands, edit files and back up.",
  ],
]);

export const roleSummaryOf = (id: string, scope?: string): string | null => {
  const local = scope?.startsWith("unit:") === true ? SERVER_SUMMARIES.get(id) : undefined;
  return local ?? ALL_BUILT_IN.find((role) => role.id === id)?.summary ?? null;
};

const isTenantBuiltIn = (id: string) => BUILT_IN_ROLES.some((role) => role.id === id);

const rankOf = (id: string, catalog: RoleCatalog) => {
  const builtIn = builtInRolesOf(catalog).findIndex((role) => role.id === id);
  if (builtIn !== -1) return builtIn;
  const custom = ALL_BUILT_IN.length;
  return isTenantBuiltIn(id)
    ? custom + 1 + BUILT_IN_ROLES.findIndex((role) => role.id === id)
    : custom;
};

interface Named {
  readonly id: string;
  readonly name: string;
}

export const inRoleOrder = <R extends Named>(
  roles: ReadonlyArray<R>,
  catalog: RoleCatalog = "org",
): ReadonlyArray<R> =>
  roles.toSorted(
    (a, b) => rankOf(a.id, catalog) - rankOf(b.id, catalog) || a.name.localeCompare(b.name),
  );

export const catalogOf = (id: string, home: AccessHome): RoleCatalog =>
  isTenantBuiltIn(id) ? "org" : catalogOfHome(home);

export const ORG_ROLES = "Organisation roles";

export const splitRoles = <R>(
  roles: ReadonlyArray<R>,
  idOf: (role: R) => string,
  catalog: RoleCatalog,
): ReadonlyArray<{ readonly group: string | null; readonly roles: ReadonlyArray<R> }> => {
  if (catalog === "org") return [{ group: null, roles }];
  return [
    { group: "Node roles", roles: roles.filter((role) => !isTenantBuiltIn(idOf(role))) },
    { group: ORG_ROLES, roles: roles.filter((role) => isTenantBuiltIn(idOf(role))) },
  ].filter((each) => each.roles.length > 0);
};

export const roleGroupsOf = <R extends Named>(roles: ReadonlyArray<R>, catalog: RoleCatalog) =>
  splitRoles(inRoleOrder(roles, catalog), (role) => role.id, catalog);

export const roleOptions = (
  roles: ReadonlyArray<Named>,
  catalog: RoleCatalog = "org",
): ReadonlyArray<SelectOption> =>
  roleGroupsOf(roles, catalog).flatMap(({ group, roles: grouped }) =>
    grouped.map((role) => ({
      value: role.id,
      label: role.name,
      roleId: role.id,
      ...(group === null ? {} : { group }),
    })),
  );

export interface Holding {
  readonly people: number;
  readonly memberships: number;
}

export const holdingsOf = (
  memberships: ReadonlyArray<Pick<Access.Membership, "roleId" | "scope" | "person">>,
  home: AccessHome,
): ReadonlyMap<string, Holding> => {
  const counted = memberships.filter((each) => (each.scope === NODE_HOME) === (home === NODE_HOME));
  const people = new Map<string, Set<string>>();
  const held = new Map<string, number>();
  for (const each of counted) {
    people.set(each.roleId, (people.get(each.roleId) ?? new Set()).add(each.person.id));
    held.set(each.roleId, (held.get(each.roleId) ?? 0) + 1);
  }
  return new Map(
    [...held].map(([role, count]) => [
      role,
      { people: people.get(role)?.size ?? 0, memberships: count },
    ]),
  );
};

export const roleNameOf = (roles: ReadonlyArray<NamedRole>, id: string) =>
  roleOf(roles, id)?.name ?? "Custom role";
