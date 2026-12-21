import { Permissions, type TokenExtension } from "@alloco/contract/pure";

import { isPermissionGrant, type TokenGrant } from "./grants.ts";
import type { PermissionsOfRole } from "./tokenDraft.ts";

type Addition = TokenExtension.Addition;
type Permission = Permissions.PermissionId;

/**
 * What one asked permission does to the token: `new` where it does not hold it there, `held`
 * where it already does, through any grant on that place or one holding it, roles included.
 * `unknown` under a role this person cannot read, which may hold it or not.
 */
export interface Change {
  readonly addition: Addition;
  readonly state: "new" | "held" | "unknown";
  /** The asked permissions on its place it comes with; empty when it was asked itself. */
  readonly with: ReadonlyArray<Permission>;
}

/** `scope` and the places that hold it. */
type CoveringOf = (scope: string) => ReadonlyArray<string>;

export interface Plan {
  readonly changes: ReadonlyArray<Change>;
  /** The token's grants once confirmed: the ones it has, with each new permission beside them. */
  readonly grants: ReadonlyArray<TokenGrant>;
  readonly adds: boolean;
}

const changeOf = (
  grants: ReadonlyArray<TokenGrant>,
  addition: Addition,
  permissionsOfRole: PermissionsOfRole,
  coveringOf: CoveringOf,
): Change["state"] => {
  const covering = coveringOf(addition.scope);
  const over = grants.filter((each) => covering.includes(each.scope));
  // Whoever holds anything on a place holds its floor there.
  if (Permissions.permissionOf(addition.permission).floor && over.length > 0) return "held";
  let unread = false;
  for (const grant of over) {
    const held = isPermissionGrant(grant)
      ? Permissions.closed([grant.permission])
      : permissionsOfRole(grant.scope, grant.roleId);
    if (held === undefined) unread = true;
    else if (held.has(addition.permission)) return "held";
  }
  return unread ? "unknown" : "new";
};

/** `permission` and all it includes: what granting it really adds. */
const reachOf = (permission: Permission): ReadonlySet<Permission> =>
  new Set([permission, ...Permissions.closed([permission])]);

/** One addition's key: a permission on a place. */
export const slotOf = (addition: Addition) => `${addition.permission}@${addition.scope}`;

/**
 * The link's additions with what each includes on its place: asking for a permission adds all it
 * includes, so the page shows and counts them too. Each asked one first, in the link's order.
 */
const withIncluded = (additions: ReadonlyArray<Addition>) => {
  const asked = new Set(additions.map(slotOf));
  const found = new Map<string, { addition: Addition; with: Array<Permission> }>();
  for (const addition of additions) found.set(slotOf(addition), { addition, with: [] });
  for (const addition of additions) {
    for (const permission of reachOf(addition.permission)) {
      const included = { permission, scope: addition.scope };
      if (asked.has(slotOf(included))) continue;
      const entry = found.get(slotOf(included)) ?? { addition: included, with: [] };
      entry.with.push(addition.permission);
      found.set(slotOf(included), entry);
    }
  }
  return [...found.values()];
};

const sameGrant = (grant: TokenGrant, addition: Addition) =>
  isPermissionGrant(grant) &&
  grant.scope === addition.scope &&
  grant.permission === addition.permission;

/** Lays an extension link's additions over a token's grants: each not held yet is granted beside them. */
export const planExtension = (
  grants: ReadonlyArray<TokenGrant>,
  additions: ReadonlyArray<Addition>,
  permissionsOfRole: PermissionsOfRole,
  coveringOf: CoveringOf = (scope) => [scope],
): Plan => {
  const changes = withIncluded(additions).flatMap((entry): ReadonlyArray<Change> => {
    const state = changeOf(grants, entry.addition, permissionsOfRole, coveringOf);
    // What comes with an asked permission and is held already says nothing worth a row.
    if (state === "held" && entry.with.length > 0) return [];
    return [{ addition: entry.addition, state, with: entry.with }];
  });
  const taken = changes
    .filter((change) => change.state !== "held")
    .map((each) => each.addition)
    .filter((addition) => !grants.some((grant) => sameGrant(grant, addition)));
  return {
    changes,
    grants: [...grants, ...taken.map(({ permission, scope }) => ({ scope, permission }))],
    adds: taken.length > 0,
  };
};

const isFloor = (permission: Permission) => Permissions.permissionOf(permission).floor;

/**
 * Whether `change` is a floor permission that another one picked brings: any access to a place
 * comes with its floor, there and on every place inside it, so it is granted whatever its own box
 * says. The outline shows such a row ticked and locked, and so must this page. Of the floors on
 * one place, the first picked stands for the others and stays free, as the outline keeps it, so
 * they can still be left out together. Where `coveringOf` cannot tell what holds a place, only
 * that place and the node lock its floor.
 */
export const comesWithPicked = (
  picked: ReadonlyArray<Change>,
  change: Change,
  coveringOf: CoveringOf,
) => {
  const { permission, scope } = change.addition;
  if (!isFloor(permission)) return false;
  const above = coveringOf(scope).filter((each) => each !== scope);
  const here = picked.filter((each) => each.addition.scope === scope);
  const standing = Permissions.FLOOR.find((floor) =>
    here.some((each) => each.addition.permission === floor),
  );
  return (
    picked.some((each) => above.includes(each.addition.scope)) ||
    here.some((each) => !isFloor(each.addition.permission)) ||
    (standing !== undefined && standing !== permission)
  );
};

/**
 * What is left unpicked once `change` is ticked or not, by the rule the outline follows: ticking
 * one ticks what it includes, and unticking one unticks every asked permission on its place that
 * includes it, and a floor the other floors it brings, so what is picked is what will be added.
 */
export const repicked = (
  changes: ReadonlyArray<Change>,
  unpicked: ReadonlySet<string>,
  change: Change,
  on: boolean,
): ReadonlySet<string> => {
  const { permission, scope } = change.addition;
  const next = new Set(unpicked);
  for (const each of changes) {
    if (each.addition.scope !== scope) continue;
    if (on && reachOf(permission).has(each.addition.permission)) next.delete(slotOf(each.addition));
    const needs = reachOf(each.addition.permission).has(permission);
    if (!on && (needs || (isFloor(permission) && isFloor(each.addition.permission)))) {
      next.add(slotOf(each.addition));
    }
  }
  return next;
};
