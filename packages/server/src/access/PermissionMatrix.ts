/**
 * Levels, as roles are still stored and edited: each role's levels turn into the permissions they
 * come to once, as the role is loaded, and `PermissionRules` decides on those.
 */
import type { Access } from "@alloco/contract";
import { Permissions } from "@alloco/contract/pure";
import * as Arr from "effect/Array";

type Category = Access.Category;
type Level = Access.Level;
type Levels = Access.Levels;
type Permission = Permissions.PermissionId;

const LEVELS: ReadonlyArray<Level> = ["none", "read", "write", "full"];

export const CATEGORIES: {
  readonly [C in Category]: { readonly floor: Level; readonly cap: Level };
} = {
  console: { floor: "none", cap: "write" },
  power: { floor: "read", cap: "write" },
  data: { floor: "none", cap: "full" },
  config: { floor: "none", cap: "full" },
  network: { floor: "read", cap: "write" },
  access: { floor: "none", cap: "full" },
  node: { floor: "none", cap: "full" },
};

export const NO_LEVELS: Levels = {
  console: "none",
  power: "none",
  data: "none",
  config: "none",
  network: "none",
  access: "none",
  node: "none",
};

export const rank = (level: Level): number => LEVELS.indexOf(level);

export const clamp = (category: Category, level: Level): Level => {
  const { floor, cap } = CATEGORIES[category];
  if (rank(level) < rank(floor)) return floor;
  return rank(level) > rank(cap) ? cap : level;
};

export const clampLevels = (levels: Levels): Levels => ({
  console: clamp("console", levels.console),
  power: clamp("power", levels.power),
  data: clamp("data", levels.data),
  config: clamp("config", levels.config),
  network: clamp("network", levels.network),
  access: clamp("access", levels.access),
  node: clamp("node", levels.node),
});

type Cell = readonly [Category, Exclude<Level, "none">];

/** The level each permission was: a role at that level or above in the category held it. */
export const WAS: { readonly [P in Permission]: Cell } = {
  "console.read": ["console", "read"],
  "console.send": ["console", "write"],
  "power.read": ["power", "read"],
  "power.control": ["power", "write"],
  "power.update": ["power", "write"],
  "files.read": ["data", "read"],
  "files.write": ["data", "write"],
  "backups.manage": ["data", "full"],
  "volumes.manage": ["config", "write"],
  "volumes.delete": ["data", "full"],
  "settings.read": ["config", "read"],
  "settings.write": ["config", "write"],
  "servers.create": ["config", "write"],
  "servers.custom": ["config", "full"],
  "servers.delete": ["config", "write"],
  "projects.manage": ["config", "full"],
  "org.manage": ["config", "full"],
  "network.read": ["network", "read"],
  "network.manage": ["network", "write"],
  "network.forward": ["network", "write"],
  "members.read": ["access", "read"],
  "members.manage": ["access", "write"],
  "roles.manage": ["access", "write"],
  "shares.manage": ["access", "write"],
  "node.read": ["node", "read"],
  "node.orgs": ["node", "write"],
  "node.orgs.delete": ["node", "full"],
  "node.recipes": ["node", "write"],
  "node.operate": ["node", "write"],
  "node.settings": ["node", "full"],
  "people.read": ["access", "read"],
  "people.manage": ["access", "write"],
  "people.impersonate": ["access", "full"],
  "node.access": ["access", "full"],
};

/**
 * The permissions a role with `levels` holds: each whose level it reaches in its category. A floor
 * permission is in no set: it comes with any grant at all.
 */
export const permissionsOf = (levels: Levels): ReadonlySet<Permission> =>
  new Set(
    Arr.filter(Permissions.PERMISSION_IDS, (id) => {
      const [category, level] = WAS[id];
      return (
        !Permissions.permissionOf(id).floor &&
        rank(clamp(category, levels[category])) >= rank(level)
      );
    }),
  );
