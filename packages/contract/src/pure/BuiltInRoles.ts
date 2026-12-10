/**
 * Built-in role IDs, names, and permission levels shared by the contract, server, and panel.
 * Fixed IDs let grants reference built-in roles on every node without a lookup.
 */

export type BuiltInLevel = "none" | "read" | "write" | "full";

export interface BuiltInLevels {
  readonly console: BuiltInLevel;
  readonly power: BuiltInLevel;
  readonly data: BuiltInLevel;
  readonly config: BuiltInLevel;
  readonly network: BuiltInLevel;
  readonly access: BuiltInLevel;
  readonly node: BuiltInLevel;
}

export const OWNER_ROLE_ID = "rol_00000000000000000000000001";
export const OPERATOR_ROLE_ID = "rol_00000000000000000000000002";
export const VIEWER_ROLE_ID = "rol_00000000000000000000000003";
export const HOST_ROLE_ID = "rol_00000000000000000000000004";
export const NODE_ADMIN_ROLE_ID = "rol_00000000000000000000000005";
export const NODE_OPERATOR_ROLE_ID = "rol_00000000000000000000000006";
export const NODE_VIEWER_ROLE_ID = "rol_00000000000000000000000007";

export type BuiltInRoleId =
  | typeof OWNER_ROLE_ID
  | typeof HOST_ROLE_ID
  | typeof OPERATOR_ROLE_ID
  | typeof VIEWER_ROLE_ID
  | typeof NODE_ADMIN_ROLE_ID
  | typeof NODE_OPERATOR_ROLE_ID
  | typeof NODE_VIEWER_ROLE_ID;

export interface BuiltInRoleSpec {
  readonly id: BuiltInRoleId;
  readonly name: string;
  readonly levels: BuiltInLevels;
}

export const TENANT_ROLES: ReadonlyArray<BuiltInRoleSpec> = [
  {
    id: OWNER_ROLE_ID,
    name: "Owner",
    levels: {
      console: "write",
      power: "write",
      data: "full",
      config: "full",
      network: "write",
      access: "write",
      node: "none",
    },
  },
  {
    id: HOST_ROLE_ID,
    name: "Host",
    levels: {
      console: "write",
      power: "write",
      data: "full",
      config: "write",
      network: "write",
      access: "read",
      node: "none",
    },
  },
  {
    id: OPERATOR_ROLE_ID,
    name: "Operator",
    levels: {
      console: "write",
      power: "write",
      data: "write",
      config: "read",
      network: "read",
      access: "read",
      node: "none",
    },
  },
  {
    id: VIEWER_ROLE_ID,
    name: "Viewer",
    levels: {
      console: "read",
      power: "read",
      data: "read",
      config: "read",
      network: "read",
      access: "read",
      node: "none",
    },
  },
];

export const NODE_ROLES: ReadonlyArray<BuiltInRoleSpec> = [
  {
    id: NODE_ADMIN_ROLE_ID,
    name: "Node Admin",
    levels: {
      console: "write",
      power: "write",
      data: "full",
      config: "full",
      network: "write",
      access: "full",
      node: "full",
    },
  },
  {
    id: NODE_OPERATOR_ROLE_ID,
    name: "Node Operator",
    levels: {
      console: "none",
      power: "read",
      data: "none",
      config: "none",
      network: "read",
      access: "none",
      node: "write",
    },
  },
  {
    id: NODE_VIEWER_ROLE_ID,
    name: "Node Viewer",
    levels: {
      console: "none",
      power: "read",
      data: "none",
      config: "none",
      network: "read",
      access: "none",
      node: "read",
    },
  },
];

export const ALL_ROLES: ReadonlyArray<BuiltInRoleSpec> = [...TENANT_ROLES, ...NODE_ROLES];
