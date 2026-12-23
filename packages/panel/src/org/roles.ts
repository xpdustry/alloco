/**
 * Roles as the panel lists them: whose they are, the built-in ones with a line on each, and the
 * order they are shown in. What a role holds is its permissions, read straight off the API.
 */
import { BuiltInRoles, Permissions } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { paths } from "../navigation/router.ts";

/** Whose roles: an organisation's (its id), or the node's own. */
export type RoleHome = string;
export const NODE_HOME = "node";

/** Where a role of `home` is open, or its roles listed when `role` is `null`. */
export const rolePath = (home: RoleHome, role: string | null) =>
  home === NODE_HOME ? paths.node("roles", role) : paths.org(home, "roles", role);

/** What a capability check on `home`'s roles or invites names. */
export const homeTargets = (home: RoleHome) =>
  home === NODE_HOME ? { scope: NODE_HOME } : { org: home };

/** The scope a role of `home` is held on when it is held on all of it. */
export const homeScope = (home: RoleHome) => (home === NODE_HOME ? NODE_HOME : `org:${home}`);

type Permission = Permissions.PermissionId;

/** Whether `home`'s roles can give `id`: what only the node grants shows on the node alone. */
export const listedIn = (home: RoleHome) => (id: Permission) =>
  home === NODE_HOME || !Permissions.NODE_ONLY.has(id);

/**
 * A draft of `base` made again on `live`, what someone else saved meanwhile: what the draft added
 * is added, with what it needs, and what it took away is taken away, with whatever needs it. The
 * rest is theirs.
 */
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

interface BuiltInRole extends Pick<Schemas["Role"], "id" | "name"> {
  readonly permissions: ReadonlyArray<BuiltInRoles.BuiltInRoleSpec["permissions"][number]>;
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
  summary: ROLE_SUMMARIES[role.id],
});

export const BUILT_IN_ROLES: ReadonlyArray<BuiltInRole> =
  BuiltInRoles.TENANT_ROLES.map(withSummary);

export const NODE_BUILT_IN_ROLES: ReadonlyArray<BuiltInRole> =
  BuiltInRoles.NODE_ROLES.map(withSummary);

export const builtInRolesOf = (home: RoleHome): ReadonlyArray<BuiltInRole> =>
  home === NODE_HOME ? NODE_BUILT_IN_ROLES : BUILT_IN_ROLES;

export const viewerRoleOf = (home: RoleHome) =>
  home === NODE_HOME ? BuiltInRoles.NODE_VIEWER_ROLE_ID : BuiltInRoles.VIEWER_ROLE_ID;

const ALL_BUILT_IN = [...BUILT_IN_ROLES, ...NODE_BUILT_IN_ROLES];

export const roleOf = (roles: ReadonlyArray<Schemas["Role"]> | undefined, id: string) =>
  roles?.find((role) => role.id === id) ?? ALL_BUILT_IN.find((role) => role.id === id);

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
  const local = scope?.startsWith("unit:") ? SERVER_SUMMARIES.get(id) : undefined;
  return local ?? ALL_BUILT_IN.find((role) => role.id === id)?.summary ?? null;
};

const isTenantBuiltIn = (id: string) => BUILT_IN_ROLES.some((role) => role.id === id);

/** An organisation's: its built-ins, then its own. The node's: its built-ins, its own, then the organisations' built-ins. */
const rankOf = (id: string, home: RoleHome) => {
  const builtIn = builtInRolesOf(home).findIndex((role) => role.id === id);
  if (builtIn !== -1) return builtIn;
  const custom = ALL_BUILT_IN.length;
  return isTenantBuiltIn(id)
    ? custom + 1 + BUILT_IN_ROLES.findIndex((role) => role.id === id)
    : custom;
};

/** Built-in roles of `home` first, from most to least power, then custom roles by name. */
export const inRoleOrder = <R extends Pick<Schemas["Role"], "id" | "name">>(
  roles: ReadonlyArray<R>,
  home: RoleHome = "org",
): ReadonlyArray<R> =>
  roles.toSorted((a, b) => rankOf(a.id, home) - rankOf(b.id, home) || a.name.localeCompare(b.name));

/**
 * Whose catalog a role of `home` is counted against: an organisation's built-in, listed on the
 * node too, can give only what an organisation can, wherever it is listed.
 */
export const catalogOf = (id: string, home: RoleHome): RoleHome =>
  home === NODE_HOME && isTenantBuiltIn(id) ? "org" : home;

/** `roles`, kept in the order given, split as `roleGroupsOf` splits them: on the node, in two. */
export const splitRoles = <R>(
  roles: ReadonlyArray<R>,
  idOf: (role: R) => string,
  home: RoleHome,
): ReadonlyArray<{ readonly group: string | null; readonly roles: ReadonlyArray<R> }> => {
  if (home !== NODE_HOME) return [{ group: null, roles }];
  return [
    { group: "Node roles", roles: roles.filter((role) => !isTenantBuiltIn(idOf(role))) },
    { group: ORG_ROLES, roles: roles.filter((role) => isTenantBuiltIn(idOf(role))) },
  ].filter((each) => each.roles.length > 0);
};

/** The heading the node's list puts the organisations' built-ins under. */
export const ORG_ROLES = "Organisation roles";

/** On the node, its own roles and the organisations' built-ins, which it holds in every organisation. */
export const roleGroupsOf = <R extends Pick<Schemas["Role"], "id" | "name">>(
  roles: ReadonlyArray<R>,
  home: RoleHome,
) => splitRoles(inRoleOrder(roles, home), (role) => role.id, home);

/** How many hold a role among `home`'s members: distinct people, and the memberships they hold. */
export interface Holding {
  readonly people: number;
  readonly memberships: number;
}

/**
 * Who holds each role where the role's `holders` counts: on the node, memberships held on the
 * node itself; in an organisation, anywhere in it. The node's list names every membership in
 * every organisation as well, which its roles' `holders` leave out.
 */
export const holdingsOf = (
  memberships: ReadonlyArray<Pick<Schemas["Membership"], "roleId" | "scope" | "person">>,
  home: RoleHome,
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

export const roleNameOf = (roles: ReadonlyArray<Schemas["Role"]> | undefined, id: string) =>
  roleOf(roles, id)?.name ?? "Custom role";
