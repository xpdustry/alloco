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
    label: "Configuration",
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

interface BuiltInRole extends Pick<Schemas["Role"], "id" | "name"> {
  readonly summary: string;
}

export const BUILT_IN_ROLES: ReadonlyArray<BuiltInRole> = [
  {
    id: "rol_00000000000000000000000001",
    name: "Owner",
    summary: "Everything where they are invited: custom images, Git builds, settings and access.",
  },
  {
    id: "rol_00000000000000000000000004",
    name: "Host",
    summary: "Create and run game servers from recipes; cannot run custom images or builds.",
  },
  {
    id: "rol_00000000000000000000000002",
    name: "Operator",
    summary: "Run servers, use their console, edit files and back up; cannot change settings.",
  },
  {
    id: "rol_00000000000000000000000003",
    name: "Viewer",
    summary: "See everything, change nothing.",
  },
];

export const NODE_BUILT_IN_ROLES: ReadonlyArray<BuiltInRole> = [
  {
    id: "rol_00000000000000000000000005",
    name: "Node Admin",
    summary: "Everything on the node: settings, updates, people, organisations and recipes.",
  },
  {
    id: "rol_00000000000000000000000006",
    name: "Node Operator",
    summary: "Create organisations, set budgets and ports, and edit recipes.",
  },
  {
    id: "rol_00000000000000000000000007",
    name: "Node Viewer",
    summary: "See the node's health, logs and history.",
  },
];

export const builtInRolesOf = (home: RoleHome): ReadonlyArray<BuiltInRole> =>
  home === NODE_HOME ? NODE_BUILT_IN_ROLES : BUILT_IN_ROLES;

const ALL_BUILT_IN = [...BUILT_IN_ROLES, ...NODE_BUILT_IN_ROLES];

const BUILT_IN_NAMES = new Map(ALL_BUILT_IN.map((role) => [role.id, role.name] as const));

/** What a built-in role is for, in one line; `null` for a custom role. */
export const roleSummaryOf = (id: string): string | null =>
  ALL_BUILT_IN.find((role) => role.id === id)?.summary ?? null;

const rankOf = (id: string) => {
  const rank = ALL_BUILT_IN.findIndex((role) => role.id === id);
  return rank === -1 ? ALL_BUILT_IN.length : rank;
};

/** Built-in roles first, from most to least power, then custom roles by name. */
export const inRoleOrder = <R extends Pick<Schemas["Role"], "id" | "name">>(
  roles: ReadonlyArray<R>,
): ReadonlyArray<R> =>
  roles.toSorted((a, b) => rankOf(a.id) - rankOf(b.id) || a.name.localeCompare(b.name));

export const roleNameOf = (roles: ReadonlyArray<Schemas["Role"]> | undefined, id: string) =>
  roles?.find((role) => role.id === id)?.name ?? BUILT_IN_NAMES.get(id) ?? "Custom role";
