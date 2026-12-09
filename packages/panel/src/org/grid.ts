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

export const FULL_MEANS = "Leaves the recipe sandbox or cannot be undone.";

const READS_SECRETS = "can read the server's secrets";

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
    means: { none: "No access", read: "View output", write: "Send commands" },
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
      read: "Browse and download files; list backups",
      write: "Edit files; create and download backups",
      full: "Restore and delete backups; delete volumes; set backup policies",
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
      write: "Edit variables, limits, and mounts; create servers from recipes",
      full: "Run custom images and Git builds; create and delete projects; rename the organisation",
    },
  },
  {
    id: "network",
    label: "Network",
    icon: "globe",
    means: { read: "View addresses", write: "Manage public ports and domains" },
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
    write: "Create and disable people; manage members of every organisation",
    full: "Reset passwords; grant and edit node roles",
  },
};

const NODE_CATEGORY: CategoryInfo = {
  id: "node",
  label: "Node",
  icon: "server",
  means: {
    none: "No access",
    read: "View node health, logs, history and builds",
    write: "Create organisations, set budgets, ports and recipe policies; edit recipes",
    full: "Change node settings, update the node, delete organisations",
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
  readonly summary: string;
}

const levelsOf = (
  base: Level,
  others: Partial<Readonly<Record<Category, Level>>> = {},
): Schemas["Levels"] => ({
  console: base,
  power: base,
  data: base,
  config: base,
  network: base,
  access: base,
  node: "none",
  ...others,
});

export const BUILT_IN_ROLES: ReadonlyArray<BuiltInRole> = [
  {
    id: "rol_00000000000000000000000001",
    name: "Owner",
    levels: levelsOf("write", { data: "full", config: "full" }),
    summary: "Everything where they are invited: custom images, Git builds, settings and access.",
  },
  {
    id: "rol_00000000000000000000000004",
    name: "Host",
    levels: levelsOf("write", { data: "full", access: "read" }),
    summary: "Create and run game servers from recipes; cannot run custom images or builds.",
  },
  {
    id: "rol_00000000000000000000000002",
    name: "Operator",
    levels: levelsOf("read", { console: "write", power: "write", data: "write" }),
    summary: "Run servers, use their console, edit files and back up; cannot change settings.",
  },
  {
    id: "rol_00000000000000000000000003",
    name: "Viewer",
    levels: levelsOf("read"),
    summary: "See everything, change nothing.",
  },
];

export const NODE_VIEWER_ROLE = "rol_00000000000000000000000007";

export const NODE_BUILT_IN_ROLES: ReadonlyArray<BuiltInRole> = [
  {
    id: "rol_00000000000000000000000005",
    name: "Node Admin",
    levels: levelsOf("write", { data: "full", config: "full", access: "full", node: "full" }),
    summary: "Full control of this node and all organisations.",
  },
  {
    id: "rol_00000000000000000000000006",
    name: "Node Operator",
    levels: { ...levelsOf("none", { power: "read", network: "read" }), node: "write" },
    summary: "Manages orgs, budgets, recipes, builds, and gateway.",
  },
  {
    id: NODE_VIEWER_ROLE,
    name: "Node Viewer",
    levels: { ...levelsOf("none", { power: "read", network: "read" }), node: "read" },
    summary: "Read-only view of node health, logs, and status.",
  },
];

export const builtInRolesOf = (home: RoleHome): ReadonlyArray<BuiltInRole> =>
  home === NODE_HOME ? NODE_BUILT_IN_ROLES : BUILT_IN_ROLES;

const ALL_BUILT_IN = [...BUILT_IN_ROLES, ...NODE_BUILT_IN_ROLES];

const BUILT_IN_NAMES = new Map(ALL_BUILT_IN.map((role) => [role.id, role.name] as const));

/** What a built-in role is for, in one line; `null` for a custom role. */
export const roleSummaryOf = (id: string): string | null =>
  ALL_BUILT_IN.find((role) => role.id === id)?.summary ?? null;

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
  roles?.find((role) => role.id === id)?.name ?? BUILT_IN_NAMES.get(id) ?? "Custom role";
