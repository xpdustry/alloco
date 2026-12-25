/**
 * Where access is held, and what a set of grants comes to on one place. The server decides calls
 * with these and the panel draws who can do what with them, so the two cannot tell it apart.
 */
import {
  FLOOR,
  PERMISSION_IDS,
  type PermissionId,
  permissionOf,
  type Reach,
} from "./Permissions.ts";

/** The node holds every organisation, an organisation its projects, a project its servers. */
export type Place =
  | { readonly kind: "node" }
  | { readonly kind: "org"; readonly org: string }
  | { readonly kind: "project"; readonly org: string; readonly project: string }
  | {
      readonly kind: "unit";
      readonly org: string;
      readonly project: string;
      readonly unit: string;
    };

/** Returns true if a grant on `held` covers the entirety of `target`. */
export const covers = (held: Place, target: Place): boolean => {
  if (held.kind === "node") return true;
  if (target.kind === "node" || held.org !== target.org) return false;
  if (held.kind === "org") return true;
  if (target.kind === "org" || held.project !== target.project) return false;
  return held.kind === "project" || (target.kind === "unit" && held.unit === target.unit);
};

/** Returns true if `held` and `target` overlap in either direction (ancestor, descendant, or equal). */
export const touches = (held: Place, target: Place): boolean =>
  covers(held, target) || covers(target, held);

/**
 * A role's permissions on a place, or what a token was granted there: each permission with all it
 * includes, as roles are stored and listed.
 */
export interface Grant<P extends Place = Place> {
  readonly place: P;
  readonly permissions: ReadonlySet<PermissionId>;
}

const IS_FLOOR: ReadonlySet<PermissionId> = new Set(FLOOR);

/** The kind of place a scope names: `node`, `org:<id>`, `project:<id>` or `unit:<id>`. */
export const kindOfScope = (scope: string): Place["kind"] => {
  if (scope.startsWith("org:")) return "org";
  if (scope.startsWith("project:")) return "project";
  return scope.startsWith("unit:") ? "unit" : "node";
};

/** How far out a place is: the node holds every other. */
const DEPTH: Readonly<Record<Reach, number>> = { node: 0, org: 1, project: 2, unit: 3 };

/**
 * Whether `permission` does anything granted on a place of `kind`: on its reach or above it. A
 * grant on one server creates no server, and one inside an organisation holds nothing of the node.
 */
export const reaches = (permission: PermissionId, kind: Place["kind"]): boolean =>
  DEPTH[kind] <= DEPTH[permissionOf(permission).reach];

/** Whether any of `grants` is at `target`, above it or inside it: a member there. */
export const sees = (grants: ReadonlyArray<Grant>, target: Place): boolean =>
  grants.some((grant) => touches(grant.place, target));

/**
 * Whether `grants` hold `permission` on all of `target`: through a grant on it or above it, which
 * is on the permission's reach or above that, so a grant on one server holds nothing of creating
 * projects. A floor permission comes with any grant on it or above it, and with seeing a place
 * inside the node at all. The node has no floor: whoever holds something inside it reads nothing
 * of the node.
 */
export const holds = (
  grants: ReadonlyArray<Grant>,
  permission: PermissionId,
  target: Place,
): boolean => {
  if (!IS_FLOOR.has(permission)) {
    return grants.some(
      (grant) =>
        covers(grant.place, target) &&
        reaches(permission, grant.place.kind) &&
        grant.permissions.has(permission),
    );
  }
  return (
    grants.some((grant) => covers(grant.place, target)) ||
    (target.kind !== "node" && sees(grants, target))
  );
};

/**
 * Whether `grants` hold `permission` on `target` and on everything inside it: what handing it out
 * there takes, and what a grant of it there would add nothing to. As `holds`, but for a floor:
 * seeing an organisation from one server inside it is not seeing its other servers, which a grant
 * of the floor on the organisation would show.
 */
export const holdsThroughout = (
  grants: ReadonlyArray<Grant>,
  permission: PermissionId,
  target: Place,
): boolean =>
  IS_FLOOR.has(permission)
    ? grants.some((grant) => covers(grant.place, target))
    : holds(grants, permission, target);

/**
 * What `grants` come to on all of `target`, in catalog order: the floor where it comes, and only
 * what does anything there, so nothing of the node off the node and no creating projects on a
 * server.
 */
export const heldOn = (grants: ReadonlyArray<Grant>, target: Place): ReadonlyArray<PermissionId> =>
  PERMISSION_IDS.filter(
    (permission) => reaches(permission, target.kind) && holds(grants, permission, target),
  );
