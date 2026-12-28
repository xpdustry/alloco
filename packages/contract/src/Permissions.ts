/**
 * The permission catalog: every named thing a role or a token grant can hold, in the groups the
 * panel, the CLI and refusals show them in. A role is a set of these; nothing is ranked.
 */

import type { IdPrefixes } from "./Ids.ts";

type ScopeKind = IdPrefixes.ScopeKind;

export type Reach = ScopeKind | "node";

export const GROUPS = [
  { id: "console", label: "Console" },
  { id: "power", label: "Power" },
  { id: "files", label: "Files and storage" },
  { id: "settings", label: "Settings" },
  { id: "servers", label: "Servers and projects" },
  { id: "network", label: "Network" },
  { id: "access", label: "Access" },
  { id: "node", label: "Node" },
] as const;

export type GroupId = (typeof GROUPS)[number]["id"];

interface Spec {
  readonly id: string;
  readonly group: GroupId;
  readonly label: string;
  /** Permissions that come with this one: holding it without them would do nothing. */
  readonly includes?: ReadonlyArray<string>;
  /** What holding it exposes, said before it is ticked or approved. */
  readonly warns?: string;
  /** Held by everyone with any access to a place, and never granted or taken. */
  readonly floor?: true;
  /**
   * The smallest place a grant of it does anything on: a grant on one server cannot create a
   * server. `node` permissions are held on the node only, by a node role.
   */
  readonly reach?: Reach;
  /** What it does held on a server, where that is less than `label` says. */
  readonly onServer?: string;
  /** What it does held on the node, where that is more than `label` says. */
  readonly onNode?: string;
}

/**
 * Roles and token grants store these IDs. Reading a stored ID that is not in this list fails, so
 * removing or renaming one requires a migration of the stored roles and token grants in the same
 * change. Adding one does not require a migration.
 */
const CATALOG = [
  { id: "console.read", group: "console", label: "View console and logs" },
  {
    id: "console.send",
    group: "console",
    label: "Send console commands",
    includes: ["console.read"],
  },
  // A command in the container reads every file and secret the server holds and changes them as
  // it likes, so whoever holds this holds those four anyway: they come with it.
  {
    id: "console.exec",
    group: "console",
    label: "Run commands in the container",
    includes: ["console.send", "files.write", "settings.write", "secrets.manage"],
    warns: "Runs anything as the server, and reads its secrets.",
  },
  { id: "status.read", group: "power", label: "View status, usage and addresses", floor: true },
  { id: "power.control", group: "power", label: "Start, stop, restart and resolve alerts" },
  { id: "power.update", group: "power", label: "Deploy, update and reinstall" },
  // A backup holds the files, so whoever reads or writes them reads or makes it. Undoing or
  // deleting backups is apart: they are what is left when files are lost.
  { id: "files.read", group: "files", label: "View and download files and backups" },
  {
    id: "files.write",
    group: "files",
    label: "Edit files and create backups",
    includes: ["files.read"],
    warns: "Can expose secrets.",
  },
  // On a server, a volume is reached through every server that mounts it: one shared with a
  // server the grant does not hold is the project's.
  {
    id: "backups.manage",
    group: "files",
    label: "Restore, delete and schedule backups",
    includes: ["files.read"],
    warns:
      "Restoring stops every server using the volume, and takes “Start, stop, restart and resolve alerts” on each.",
  },
  {
    id: "volumes.manage",
    group: "files",
    label: "Create, resize and mount volumes",
    onServer: "Resize and mount its volumes",
  },
  { id: "volumes.delete", group: "files", label: "Delete volumes", reach: "project" },
  { id: "settings.read", group: "settings", label: "View settings and builds" },
  {
    id: "settings.write",
    group: "settings",
    label: "Edit settings",
    includes: ["settings.read"],
    warns: "Can expose secrets.",
  },
  {
    id: "secrets.manage",
    group: "settings",
    label: "Reveal and edit stored secrets",
    includes: ["settings.read"],
    warns: "Reveals secret values.",
  },
  {
    id: "org.manage",
    group: "settings",
    label: "Manage organisation settings, integrations and backup policies",
    reach: "org",
  },
  {
    id: "servers.create",
    group: "servers",
    label: "Create servers from recipes",
    reach: "project",
  },
  {
    id: "servers.custom",
    group: "servers",
    label: "Run custom images and Git builds",
    warns: "Can expose secrets.",
    reach: "project",
  },
  // Limits spend the organisation's budget, as creating a server does: editing the rest of its
  // settings does not, so a role can be given those without these.
  {
    id: "servers.resize",
    group: "servers",
    label: "Change CPU, memory and process limits",
    includes: ["settings.write"],
  },
  { id: "servers.delete", group: "servers", label: "Delete servers" },
  { id: "projects.manage", group: "servers", label: "Create and delete projects", reach: "org" },
  { id: "network.manage", group: "network", label: "Manage ports and domains" },
  {
    id: "network.forward",
    group: "network",
    label: "Connect to private ports",
    warns: "Reaches whatever answers there, databases included.",
  },
  {
    id: "members.read",
    group: "access",
    label: "View members, roles and invites",
    onNode: "View accounts, members, roles and invites",
  },
  {
    id: "members.manage",
    group: "access",
    label: "Invite, change and remove members",
    includes: ["members.read"],
    warns: "Only up to what you hold yourself.",
  },
  {
    id: "roles.manage",
    group: "access",
    label: "Create and edit roles",
    includes: ["members.read"],
    reach: "org",
  },
  { id: "shares.manage", group: "access", label: "Share a server with another organisation" },
  { id: "node.read", group: "node", label: "View node health, logs and activity", reach: "node" },
  {
    id: "node.orgs",
    group: "node",
    label: "Create organisations, set budgets and ports",
    includes: ["node.read"],
    reach: "node",
  },
  {
    id: "node.orgs.delete",
    group: "node",
    label: "Delete organisations",
    includes: ["node.orgs"],
    reach: "node",
  },
  {
    id: "node.recipes",
    group: "node",
    label: "Edit recipes and build settings",
    includes: ["node.read"],
    reach: "node",
  },
  {
    id: "node.settings",
    group: "node",
    label: "Manage node settings, alerts, updates and backups",
    includes: ["node.read"],
    reach: "node",
  },
  {
    id: "people.manage",
    group: "node",
    label: "Create and disable accounts",
    includes: ["members.read"],
    reach: "node",
  },
  {
    id: "people.impersonate",
    group: "node",
    label: "Reset passwords and view as someone",
    includes: ["members.read"],
    warns: "A way in as that person.",
    reach: "node",
  },
  {
    id: "node.access",
    group: "node",
    label: "Give and change access to the node",
    includes: ["members.read"],
    warns: "Reaches every organisation.",
    reach: "node",
  },
] as const satisfies ReadonlyArray<Spec>;

export type PermissionId = (typeof CATALOG)[number]["id"];

export interface Permission {
  readonly id: PermissionId;
  readonly group: GroupId;
  readonly label: string;
  readonly includes: ReadonlyArray<PermissionId>;
  readonly warns: string | null;
  readonly floor: boolean;
  readonly reach: Reach;
  /** What it does held on a server: `label`, unless that says more. */
  readonly onServer: string;
  /** What it does held on the node: `label`, unless that says less. */
  readonly onNode: string;
}

/** Checked as it is assigned: a permission includes only permissions the catalog names. */
const ENTRIES: ReadonlyArray<
  Spec & { readonly id: PermissionId; readonly includes?: ReadonlyArray<PermissionId> }
> = CATALOG;

export const PERMISSIONS: ReadonlyArray<Permission> = ENTRIES.map((spec) => ({
  id: spec.id,
  group: spec.group,
  label: spec.label,
  includes: spec.includes ?? [],
  warns: spec.warns ?? null,
  floor: spec.floor === true,
  reach: spec.reach ?? "unit",
  onServer: spec.onServer ?? spec.label,
  onNode: spec.onNode ?? spec.label,
}));

export const PERMISSION_IDS: ReadonlyArray<PermissionId> = PERMISSIONS.map((each) => each.id);

const BY_ID: ReadonlyMap<string, Permission> = new Map(PERMISSIONS.map((each) => [each.id, each]));

export const isPermissionId = (value: string): value is PermissionId => BY_ID.has(value);

export const permissionOf = (id: PermissionId): Permission => {
  const found = BY_ID.get(id);
  if (found === undefined) throw new Error(`Unknown permission ${id}`);
  return found;
};

/** What `id` does held on `scope`: on a server that may be less, and on the node more. */
export const labelOn = (id: PermissionId, scope: string): string => {
  const permission = permissionOf(id);
  if (scope === "node") return permission.onNode;
  return scope.startsWith("unit:") ? permission.onServer : permission.label;
};

/** Everyone with any access to a place holds these there. */
export const FLOOR: ReadonlyArray<PermissionId> = PERMISSIONS.filter((each) => each.floor).map(
  (each) => each.id,
);

/** A role inside an organisation cannot include these permissions. They act on the node itself. */
export const NODE_ONLY: ReadonlySet<PermissionId> = new Set(
  PERMISSIONS.filter((each) => each.reach === "node").map((each) => each.id),
);

/**
 * What an organisation that only runs recipes refuses to everyone, whatever they hold: running
 * commands, custom servers and their builds. The server's rules are tested against it, so the
 * panel can say so where it lists who holds them.
 */
export const RECIPES_ONLY_REFUSED: ReadonlySet<PermissionId> = new Set<PermissionId>([
  "console.exec",
  "servers.custom",
]);

/**
 * What holding `ids` comes to: each with all it includes, and never a floor permission, which no
 * set needs to name. This is the form a role is stored and compared in.
 */
export const closed = (ids: Iterable<PermissionId>): ReadonlySet<PermissionId> => {
  const held = new Set<PermissionId>();
  const add = (id: PermissionId) => {
    const permission = permissionOf(id);
    if (permission.floor || held.has(id)) return;
    held.add(id);
    for (const included of permission.includes) add(included);
  };
  for (const id of ids) add(id);
  return held;
};

/** `closed`, without what only the node holds: the most a role inside an organisation can be. */
export const closedInTenant = (ids: Iterable<PermissionId>): ReadonlySet<PermissionId> =>
  new Set([...closed(ids)].filter((id) => !NODE_ONLY.has(id)));

/** In catalog order, so two equal sets print and store alike. */
export const sorted = (ids: Iterable<PermissionId>): ReadonlyArray<PermissionId> => {
  const held = new Set(ids);
  return PERMISSION_IDS.filter((id) => held.has(id));
};
