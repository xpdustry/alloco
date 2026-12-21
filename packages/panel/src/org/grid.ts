import { BuiltInRoles } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import type { IconName } from "../ui/Icons.tsx";

export type Category = keyof Schemas["Levels"];
export type Level = Schemas["Level"];

export const LEVELS: ReadonlyArray<Level> = ["none", "read", "write", "full"];

export const LEVEL_LABELS: Readonly<Record<Level, string>> = {
  none: "None",
  read: "Read",
  write: "Write",
  full: "Full",
};

const READS_SECRETS = "can expose server secrets";

/** Whose roles: an organisation's (its id), or the node's own. */
export type RoleHome = string;
export const NODE_HOME = "node";

/** What a capability check on `home`'s roles or invites names. */
export const homeTargets = (home: RoleHome) =>
  home === NODE_HOME ? { scope: NODE_HOME } : { org: home };

/** The scope a role of `home` is held on when it is held on all of it. */
export const homeScope = (home: RoleHome) => (home === NODE_HOME ? NODE_HOME : `org:${home}`);

interface CategoryInfo {
  readonly id: Category;
  readonly label: string;
  readonly icon: IconName;
  readonly means: Partial<Readonly<Record<Level, string>>>;
  readonly warns?: Partial<Readonly<Record<Level, string>>>;
}

/**
 * Omitted levels do not exist on the node (Power/Network start at Read; Console/Power/Network cap
 * below Full). `warns` says what a level gives beyond its plain meaning.
 */
const TENANT_CATEGORIES: ReadonlyArray<CategoryInfo> = [
  {
    id: "console",
    label: "Console",
    icon: "terminal",
    means: { none: "No access", read: "View output", write: "View output and send commands" },
    warns: { write: `Running commands ${READS_SECRETS}.` },
  },
  {
    id: "power",
    label: "Power",
    icon: "power",
    means: {
      read: "View status and usage",
      write: "Start, stop, restart, redeploy, and update",
    },
  },
  {
    id: "data",
    label: "Data",
    icon: "disk",
    means: {
      none: "No access",
      read: "Browse and download files and list backups",
      write: "Browse, download and edit files. Create and download backups.",
      full: "Edit files, manage backups, restore or delete volumes and set volume backup policies",
    },
    warns: { write: `Editing files ${READS_SECRETS}.` },
  },
  {
    id: "config",
    label: "Config",
    icon: "sliders",
    means: {
      none: "No access",
      read: "View settings",
      write: "Edit settings, reveal secrets and create servers from recipes",
      full: "Edit settings, reveal secrets, run custom images and builds, and manage projects and organisation settings",
    },
  },
  {
    id: "network",
    label: "Network",
    icon: "globe",
    means: {
      read: "View addresses",
      write: "Manage ports and domains, and connect to private ports",
    },
    warns: {
      write: "Connecting to a private port reaches whatever answers there, databases included.",
    },
  },
  {
    id: "access",
    label: "Access",
    icon: "users",
    means: {
      none: "No access",
      read: "View access list",
      write: "Invite, update, and remove members",
    },
  },
];

/** Access reaches Full on the node only: there it decides who the node's people are. */
const NODE_ACCESS: CategoryInfo = {
  id: "access",
  label: "Access",
  icon: "users",
  means: {
    none: "No access",
    read: "View people and access lists",
    write: "Create and disable accounts and manage organisation members",
    full: "Manage accounts, reset passwords and grant node roles",
  },
};

const NODE_CATEGORY: CategoryInfo = {
  id: "node",
  label: "Node",
  icon: "server",
  means: {
    none: "No access",
    read: "View node health, logs, activity and builds",
    write: "Create organisations and manage budgets, ports and recipes",
    full: "Manage organisations, budgets, ports, recipes, node settings and updates",
  },
};

/** The Node category and Access above Write are the node's own: an organisation's roles never hold them. */
export const categoriesOf = (home: RoleHome): ReadonlyArray<CategoryInfo> =>
  home === NODE_HOME
    ? [
        ...TENANT_CATEGORIES.filter((category) => category.id !== "access"),
        NODE_ACCESS,
        NODE_CATEGORY,
      ]
    : TENANT_CATEGORIES;

/** The matrix's row order: the node first, then from who decides to what runs. */
const MATRIX_ORDER: ReadonlyArray<Category> = [
  "node",
  "access",
  "config",
  "power",
  "data",
  "console",
  "network",
];

const SUBTITLES: Readonly<Record<Category, string>> = {
  node: "Orgs, budgets, recipes, updates",
  access: "Members, roles, invites",
  config: "Variables, process, resources",
  power: "Start, stop, restart, alerts",
  data: "Files, volumes, backups",
  console: "Live logs and commands",
  network: "Ports and domains",
};

export interface MatrixRow {
  readonly id: Category;
  readonly label: string;
  readonly subtitle: string;
  /** What each level gives here; a level left out does not exist for this category. */
  readonly means: Partial<Readonly<Record<Level, string>>>;
  readonly warns?: CategoryInfo["warns"];
  /** The Node row outside the node scope: shown, but nothing can be picked. */
  readonly locked: boolean;
}

/**
 * The matrix's rows at a place. `atNode` is whether it is the whole node; `nodeRow` whether the Node
 * row shows at all (an organisation's roles never hold it). `noneAlways` offers None on every row,
 * as a token holds nothing of a category it is not granted.
 */
export const matrixRows = ({
  atNode,
  nodeRow,
  noneAlways = false,
}: {
  readonly atNode: boolean;
  readonly nodeRow: boolean;
  readonly noneAlways?: boolean;
}): ReadonlyArray<MatrixRow> => {
  const infos = new Map(categoriesOf(atNode ? NODE_HOME : "org").map((info) => [info.id, info]));
  const node = categoriesOf(NODE_HOME).find((info) => info.id === "node");
  return MATRIX_ORDER.flatMap((id) => {
    const info = id === "node" ? node : infos.get(id);
    if (info === undefined || (id === "node" && !nodeRow)) return [];
    return [
      {
        id,
        label: info.label,
        subtitle: id === "access" && atNode ? "Members, roles, people" : SUBTITLES[id],
        means: noneAlways ? { none: "No access", ...info.means } : info.means,
        warns: info.warns,
        locked: id === "node" && !atNode,
      },
    ];
  });
};

export const withLevel = (
  levels: Schemas["Levels"],
  category: Category,
  level: Level,
): Schemas["Levels"] => ({ ...levels, [category]: level });

export const LOWEST: Schemas["Levels"] = {
  console: "none",
  power: "read",
  data: "none",
  config: "none",
  network: "read",
  access: "none",
  node: "none",
};

interface BuiltInRole extends Pick<Schemas["Role"], "id" | "name" | "levels"> {
  readonly permissions: ReadonlyArray<BuiltInRoles.BuiltInRoleSpec["permissions"][number]>;
  readonly summary: string;
}

const ROLE_SUMMARIES: Readonly<Record<BuiltInRoles.BuiltInRoleId, string>> = {
  [BuiltInRoles.OWNER_ROLE_ID]: "Manage servers, secrets and access. Run custom images and builds.",
  [BuiltInRoles.HOST_ROLE_ID]: "Manage servers, secrets and backups. Create servers from recipes.",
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

export const viewerRoleOf = (home: RoleHome) =>
  home === NODE_HOME ? BuiltInRoles.NODE_VIEWER_ROLE_ID : BuiltInRoles.VIEWER_ROLE_ID;

export const NODE_BUILT_IN_ROLES: ReadonlyArray<BuiltInRole> =
  BuiltInRoles.NODE_ROLES.map(withSummary);

export const builtInRolesOf = (home: RoleHome): ReadonlyArray<BuiltInRole> =>
  home === NODE_HOME ? NODE_BUILT_IN_ROLES : BUILT_IN_ROLES;

const ALL_BUILT_IN = [...BUILT_IN_ROLES, ...NODE_BUILT_IN_ROLES];

export const roleOf = (roles: ReadonlyArray<Schemas["Role"]> | undefined, id: string) =>
  roles?.find((role) => role.id === id) ?? ALL_BUILT_IN.find((role) => role.id === id);

const SERVER_SUMMARIES = new Map<string, string>([
  [BuiltInRoles.OWNER_ROLE_ID, "Manage this server, its settings, secrets, backups and access."],
  [BuiltInRoles.HOST_ROLE_ID, "Manage this server, its settings, secrets, backups and networking."],
  [
    BuiltInRoles.OPERATOR_ROLE_ID,
    "Run this server, send console commands, edit files and back up.",
  ],
]);

export const roleSummaryOf = (id: string, scope?: string): string | null => {
  const local = scope?.startsWith("unit:") ? SERVER_SUMMARIES.get(id) : undefined;
  return local ?? ALL_BUILT_IN.find((role) => role.id === id)?.summary ?? null;
};

/**
 * A server grant reaches the volumes only servers it holds use, and their backups, and deletes the
 * server: never builds, new servers, or creating and deleting volumes, which are the project's.
 */
const SERVER_DETAILS: Partial<Record<Category, Partial<Record<Level, string>>>> = {
  data: {
    read: "Browse and download files and list backups of its volumes",
    write: "Browse, download and edit files. Create and download backups of its volumes.",
    full: "Edit files, manage backups of its volumes, restore them and set their backup policies",
  },
  config: {
    write: "Edit settings, reveal secrets, resize its volumes, and delete it if it runs a recipe",
    full: "Edit settings, reveal secrets, resize its volumes, and delete it",
  },
};

export const permissionDetail = (scope: string, category: Category, level: Level) => {
  const local = scope.startsWith("unit:") ? SERVER_DETAILS[category]?.[level] : undefined;
  if (local !== undefined) return local;
  if (scope.startsWith("project:") && category === "config" && level === "full")
    return "Edit settings, reveal secrets and run custom images and builds";
  return categoriesOf(scope).find(({ id }) => id === category)?.means[level] ?? LEVEL_LABELS[level];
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

/** On the node, its own roles and the organisations' built-ins, which it holds in every organisation. */
export const roleGroupsOf = <R extends Pick<Schemas["Role"], "id" | "name">>(
  roles: ReadonlyArray<R>,
  home: RoleHome,
): ReadonlyArray<{ readonly group: string | null; readonly roles: ReadonlyArray<R> }> => {
  const ordered = inRoleOrder(roles, home);
  if (home !== NODE_HOME) return [{ group: null, roles: ordered }];
  return [
    { group: "Node roles", roles: ordered.filter((role) => !isTenantBuiltIn(role.id)) },
    { group: "In every organisation", roles: ordered.filter((role) => isTenantBuiltIn(role.id)) },
  ].filter((each) => each.roles.length > 0);
};

export const roleNameOf = (roles: ReadonlyArray<Schemas["Role"]> | undefined, id: string) =>
  roleOf(roles, id)?.name ?? "Custom role";
