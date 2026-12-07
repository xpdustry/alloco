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

/**
 * Omitted levels do not exist on the node (Power/Network start at Read; Console/Power/Network/Access
 * cap below Full). `warns` says what a level gives beyond its plain meaning.
 */
export const CATEGORIES: ReadonlyArray<{
  readonly id: Category;
  readonly label: string;
  readonly icon: IconName;
  readonly means: Partial<Readonly<Record<Level, string>>>;
  readonly warns?: Partial<Readonly<Record<Level, string>>>;
}> = [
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

const BUILT_IN_NAMES = new Map(BUILT_IN_ROLES.map((role) => [role.id, role.name] as const));

/** What a built-in role is for, in one line; `null` for a custom role. */
export const roleSummaryOf = (id: string): string | null =>
  BUILT_IN_ROLES.find((role) => role.id === id)?.summary ?? null;

const rankOf = (id: string) => {
  const rank = BUILT_IN_ROLES.findIndex((role) => role.id === id);
  return rank === -1 ? BUILT_IN_ROLES.length : rank;
};

/** Built-in roles first, from most to least power, then custom roles by name. */
export const inRoleOrder = <R extends Pick<Schemas["Role"], "id" | "name">>(
  roles: ReadonlyArray<R>,
): ReadonlyArray<R> =>
  roles.toSorted((a, b) => rankOf(a.id) - rankOf(b.id) || a.name.localeCompare(b.name));

export const roleNameOf = (roles: ReadonlyArray<Schemas["Role"]> | undefined, id: string) =>
  roles?.find((role) => role.id === id)?.name ?? BUILT_IN_NAMES.get(id) ?? "Custom role";
