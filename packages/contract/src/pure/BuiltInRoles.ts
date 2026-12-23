/**
 * Built-in role IDs, names, and permissions shared by the contract, server, and panel.
 * Fixed IDs let grants reference built-in roles on every node without a lookup.
 */
import { closed, PERMISSION_IDS, type PermissionId, sorted } from "./Permissions.ts";

export const OWNER_ROLE_ID = "rol_00000000000000000000000001";
export const OPERATOR_ROLE_ID = "rol_00000000000000000000000002";
export const VIEWER_ROLE_ID = "rol_00000000000000000000000003";
export const HOST_ROLE_ID = "rol_00000000000000000000000004";
export const NODE_ADMIN_ROLE_ID = "rol_00000000000000000000000005";
export const NODE_OPERATOR_ROLE_ID = "rol_00000000000000000000000006";
export const NODE_VIEWER_ROLE_ID = "rol_00000000000000000000000007";
export const MAINTAINER_ROLE_ID = "rol_00000000000000000000000008";

export type BuiltInRoleId =
  | typeof OWNER_ROLE_ID
  | typeof HOST_ROLE_ID
  | typeof MAINTAINER_ROLE_ID
  | typeof OPERATOR_ROLE_ID
  | typeof VIEWER_ROLE_ID
  | typeof NODE_ADMIN_ROLE_ID
  | typeof NODE_OPERATOR_ROLE_ID
  | typeof NODE_VIEWER_ROLE_ID;

export interface BuiltInRoleSpec {
  readonly id: BuiltInRoleId;
  readonly name: string;
  /** What the role holds, each with all it includes, in catalog order: as it is stored. */
  readonly permissions: ReadonlyArray<PermissionId>;
}

/** All a role holds, spelled out in catalog order: what is listed, with everything that includes. */
const held = (listed: ReadonlyArray<PermissionId>): ReadonlyArray<PermissionId> =>
  sorted(closed(listed));

const VIEWER: ReadonlyArray<PermissionId> = [
  "console.read",
  "files.read",
  "settings.read",
  "members.read",
];

const OPERATOR: ReadonlyArray<PermissionId> = [
  ...VIEWER,
  "console.send",
  "power.control",
  "power.update",
  "files.write",
];

const HOST: ReadonlyArray<PermissionId> = [
  ...OPERATOR,
  "console.exec",
  "backups.manage",
  "volumes.manage",
  "volumes.delete",
  "servers.create",
  "servers.resize",
  "servers.delete",
  "network.manage",
  "network.forward",
];

/**
 * Looks after servers in someone else's organisation, and who may reach them: a friend's game
 * server hosted on the owner's node. Everything Operator does, with the server's settings, secrets,
 * backups and private ports, and its members, never above what they hold themselves. What spends
 * the organisation's budget or reaches beyond the server stays the owner's: creating, deleting or
 * resizing volumes and servers, custom images, commands in the container, public ports and the
 * owner's domains.
 *
 * Leaving out `console.exec` takes away the shell, not running code: settings (managed files,
 * environment variables) and files on a moddable server can run code in the servers it is held on,
 * as for anyone holding those. Hardening keeps that inside them. A project's servers share its
 * network and its secrets, so give it on the friend's own project.
 */
const MAINTAINER: ReadonlyArray<PermissionId> = [
  ...OPERATOR,
  "backups.manage",
  "settings.write",
  "secrets.manage",
  "network.forward",
  "members.manage",
];

const OWNER: ReadonlyArray<PermissionId> = [
  ...HOST,
  "servers.custom",
  "projects.manage",
  "org.manage",
  "members.manage",
  "roles.manage",
  "shares.manage",
];

export const TENANT_ROLES: ReadonlyArray<BuiltInRoleSpec> = [
  {
    id: OWNER_ROLE_ID,
    name: "Owner",
    permissions: held(OWNER),
  },
  {
    id: HOST_ROLE_ID,
    name: "Host",
    permissions: held(HOST),
  },
  {
    id: MAINTAINER_ROLE_ID,
    name: "Maintainer",
    permissions: held(MAINTAINER),
  },
  {
    id: OPERATOR_ROLE_ID,
    name: "Operator",
    permissions: held(OPERATOR),
  },
  {
    id: VIEWER_ROLE_ID,
    name: "Viewer",
    permissions: held(VIEWER),
  },
];

export const NODE_ROLES: ReadonlyArray<BuiltInRoleSpec> = [
  {
    id: NODE_ADMIN_ROLE_ID,
    name: "Node Admin",
    permissions: held(PERMISSION_IDS),
  },
  {
    id: NODE_OPERATOR_ROLE_ID,
    name: "Node Operator",
    permissions: held(["node.orgs", "node.recipes"]),
  },
  {
    id: NODE_VIEWER_ROLE_ID,
    name: "Node Viewer",
    permissions: held(["node.read"]),
  },
];

export const ALL_ROLES: ReadonlyArray<BuiltInRoleSpec> = [...TENANT_ROLES, ...NODE_ROLES];
