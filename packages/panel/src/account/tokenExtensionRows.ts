import { Permissions, PermissionScopes, type TokenExtension } from "@alloco/contract";

import {
  isPermissionGrant,
  NODE_SCOPE,
  type Place as Listed,
  type TokenGrant,
} from "../access/grantScopes.ts";
import type { PermissionsOfRole } from "./tokenGrantDraft.ts";

type Addition = TokenExtension.Addition;
type Permission = Permissions.PermissionId;
type Place = PermissionScopes.Place;

const idOf = (scope: string) => scope.slice(scope.indexOf(":") + 1);

export const placeOf = (places: ReadonlyArray<Listed>, scope: string): Place => {
  if (scope === NODE_SCOPE) return { kind: "node" };
  const id = idOf(scope);
  const listed = places.find((place) => place.scope === scope);
  if (listed === undefined) {
    if (scope.startsWith("org:")) return { kind: "org", org: id };
    if (scope.startsWith("project:")) return { kind: "project", org: scope, project: id };
    return { kind: "unit", org: scope, project: scope, unit: id };
  }
  if (listed.kind === "node" || listed.kind === "org") return placeOf([], scope);
  if (listed.kind === "project") return { kind: "project", org: listed.org, project: id };
  const project = listed.within.find((each) => each.startsWith("project:")) ?? scope;
  return { kind: "unit", org: listed.org, project: idOf(project), unit: id };
};

export interface Ground {
  readonly placeOf: (scope: string) => Place;
  readonly held: ReadonlyArray<PermissionScopes.Grant>;
  readonly mayHold: ReadonlyArray<PermissionScopes.Grant>;
}

const NOTHING: ReadonlySet<Permission> = new Set();
const EVERYTHING: ReadonlySet<Permission> = new Set(Permissions.PERMISSION_IDS);

export const groundOf = (
  grants: ReadonlyArray<TokenGrant>,
  permissionsOfRole: PermissionsOfRole,
  placeIn: (scope: string) => Place,
): Ground => {
  const placed = new Map<string, Place>();
  const at = (scope: string) => {
    const found = placed.get(scope) ?? placeIn(scope);
    placed.set(scope, found);
    return found;
  };
  const read = (unread: ReadonlySet<Permission>) =>
    grants.map((grant): PermissionScopes.Grant => ({
      place: at(grant.scope),
      permissions: isPermissionGrant(grant)
        ? Permissions.closed([grant.permission])
        : Permissions.closed(permissionsOfRole(grant.scope, grant.roleId) ?? unread),
    }));
  return { placeOf: at, held: read(NOTHING), mayHold: read(EVERYTHING) };
};

export interface Change {
  readonly addition: Addition;
  readonly state: "new" | "held" | "unknown";
  readonly with: ReadonlyArray<Permission>;
}

export const slotOf = (addition: Addition) => `${addition.permission}@${addition.scope}`;

const reachOf = (permission: Permission): ReadonlySet<Permission> =>
  new Set([permission, ...Permissions.closed([permission])]);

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

const holdsOn = (
  ground: Ground,
  grants: ReadonlyArray<PermissionScopes.Grant>,
  addition: Addition,
) => PermissionScopes.holdsThroughout(grants, addition.permission, ground.placeOf(addition.scope));

export const changesOf = (
  ground: Ground,
  additions: ReadonlyArray<Addition>,
): ReadonlyArray<Change> =>
  withIncluded(additions).flatMap((entry): ReadonlyArray<Change> => {
    const state = holdsOn(ground, ground.held, entry.addition)
      ? "held"
      : holdsOn(ground, ground.mayHold, entry.addition)
        ? "unknown"
        : "new";
    if (state === "held" && entry.with.length > 0) return [];
    return [{ addition: entry.addition, state, with: entry.with }];
  });

export interface Bringer {
  readonly change: Change;
  readonly from: "here" | "above";
}

export type Row =
  | {
      readonly kind: "add";
      readonly change: Change;
      readonly picked: boolean;
      readonly sent: boolean;
      readonly by: Bringer | null;
      readonly with: ReadonlyArray<Permission>;
    }
  | { readonly kind: "checking" | "held" | "above"; readonly change: Change };

const grantOf = (ground: Ground, change: Change): PermissionScopes.Grant => ({
  place: ground.placeOf(change.addition.scope),
  permissions: Permissions.closed([change.addition.permission]),
});

const isFloor = (permission: Permission) => Permissions.permissionOf(permission).floor;

const DEPTH: Readonly<Record<Place["kind"], number>> = { node: 0, org: 1, project: 2, unit: 3 };

const standingOf = (ground: Ground, offered: ReadonlyArray<Change>, sent: ReadonlySet<string>) => {
  const key = (change: Change) =>
    [
      sent.has(slotOf(change.addition)) ? 0 : 1,
      DEPTH[ground.placeOf(change.addition.scope).kind],
      offered.indexOf(change),
    ].reduce((sum, part) => sum * 1000 + part, 0);
  const ranked = offered.toSorted((a, b) => key(a) - key(b));
  return (change: Change) => ranked.indexOf(change);
};

const tiedTo = (
  ground: Ground,
  rank: (change: Change) => number,
  gone: Change,
  other: Change,
): boolean => {
  const { permission, scope } = gone.addition;
  if (!isFloor(permission)) {
    return other.addition.scope === scope && reachOf(other.addition.permission).has(permission);
  }
  return (
    isFloor(other.addition.permission) &&
    rank(other) > rank(gone) &&
    holdsOn(ground, [grantOf(ground, other)], gone.addition)
  );
};

const fallingWith = (
  ground: Ground,
  rank: (change: Change) => number,
  sent: ReadonlyArray<Change>,
  change: Change,
): ReadonlySet<Change> => {
  const off = new Set([change]);
  for (let grew = true; grew;) {
    const more = sent.filter(
      (other) => !off.has(other) && [...off].some((gone) => tiedTo(ground, rank, gone, other)),
    );
    for (const other of more) off.add(other);
    grew = more.length > 0;
  }
  return off;
};

const nearestBringer = (
  ground: Ground,
  sent: ReadonlyArray<Change>,
  change: Change,
): Bringer | null => {
  const depth = (each: Change) => DEPTH[ground.placeOf(each.addition.scope).kind];
  const bringers = sent
    .filter((each) => holdsOn(ground, [grantOf(ground, each)], change.addition))
    .toSorted((a, b) => depth(b) - depth(a));
  const [nearest] = bringers;
  if (nearest === undefined) return null;
  const here = nearest.addition.scope === change.addition.scope;
  return { change: nearest, from: here ? "here" : "above" };
};

const choiceOf = (
  ground: Ground,
  offered: ReadonlyArray<Change>,
  unpicked: ReadonlySet<string>,
) => {
  const sent = offered.filter((change) => !unpicked.has(slotOf(change.addition)));
  const rank = standingOf(ground, offered, new Set(sent.map((change) => slotOf(change.addition))));
  return { sent, rank };
};

export const rowsOf = (
  ground: Ground,
  changes: ReadonlyArray<Change>,
  kindOf: (change: Change) => Row["kind"],
  unpicked: ReadonlySet<string>,
): ReadonlyArray<Row> => {
  const kinds = new Map(changes.map((change) => [change, kindOf(change)]));
  const open = new Set(
    changes.flatMap((change) => (kinds.get(change) === "above" ? [] : [slotOf(change.addition)])),
  );
  const listed = changes.filter(
    (change) =>
      change.with.length === 0 ||
      change.with.some((permission) =>
        open.has(slotOf({ permission, scope: change.addition.scope })),
      ),
  );
  const offered = listed.filter((change) => kinds.get(change) === "add");
  const { sent, rank } = choiceOf(ground, offered, unpicked);
  const holds = (grants: ReadonlyArray<Change>, change: Change) =>
    holdsOn(
      ground,
      [...ground.held, ...grants.map((each) => grantOf(ground, each))],
      change.addition,
    );
  const unticked = new Set(
    offered.flatMap((change) => (holds(sent, change) ? [] : [slotOf(change.addition)])),
  );
  return listed.map((change): Row => {
    const kind = kinds.get(change) ?? "checking";
    if (kind !== "add") return { kind, change };
    const picked = holds(sent, change);
    const off = fallingWith(ground, rank, sent, change);
    const left = sent.filter((each) => !off.has(each));
    const by = picked && holds(left, change) ? nearestBringer(ground, left, change) : null;
    const asked = change.with.filter(
      (permission) => !unticked.has(slotOf({ permission, scope: change.addition.scope })),
    );
    return { kind, change, picked, sent: sent.includes(change), by, with: asked };
  });
};

export const comingWith = (row: Row): ReadonlyArray<Permission> =>
  row.kind === "add" ? row.with : row.change.with;

export interface Choice {
  readonly unpicked: ReadonlySet<string>;
  readonly chosen: ReadonlySet<string>;
}

export const UNTOUCHED: Choice = { unpicked: new Set(), chosen: new Set() };

const orphansOf = (
  sent: ReadonlyArray<Change>,
  chosen: ReadonlySet<string>,
): ReadonlyArray<Change> => {
  const own = sent.filter(
    (change) => change.with.length === 0 || chosen.has(slotOf(change.addition)),
  );
  const brought = new Set(
    own.flatMap(({ addition: { permission, scope } }) =>
      [...reachOf(permission)].map((id) => slotOf({ permission: id, scope })),
    ),
  );
  return sent.filter((change) => !brought.has(slotOf(change.addition)));
};

export const repicked = (
  ground: Ground,
  rows: ReadonlyArray<Row>,
  { unpicked, chosen }: Choice,
  change: Change,
  on: boolean,
): Choice => {
  const { permission, scope } = change.addition;
  if (on) {
    const reach = new Set([...reachOf(permission)].map((id) => slotOf({ permission: id, scope })));
    return {
      unpicked: new Set([...unpicked].filter((slot) => !reach.has(slot))),
      chosen: new Set([...chosen, slotOf(change.addition)]),
    };
  }
  const offered = rows.flatMap((row) => (row.kind === "add" ? [row.change] : []));
  const { sent, rank } = choiceOf(ground, offered, unpicked);
  const off = fallingWith(ground, rank, sent, change);
  const waiting = rows.flatMap((row) =>
    row.kind === "checking" && !unpicked.has(slotOf(row.change.addition)) ? [row.change] : [],
  );
  const left = [...sent, ...waiting].filter((each) => !off.has(each));
  const gone = [...off, ...orphansOf(left, chosen)].map((each) => slotOf(each.addition));
  return {
    unpicked: new Set([...unpicked, ...gone]),
    chosen: new Set([...chosen].filter((slot) => !gone.includes(slot))),
  };
};

const sameGrant = (grant: TokenGrant, addition: Addition) =>
  isPermissionGrant(grant) &&
  grant.scope === addition.scope &&
  grant.permission === addition.permission;

const carries = (other: Addition, addition: Addition) =>
  other.scope === addition.scope &&
  other.permission !== addition.permission &&
  !isFloor(other.permission) &&
  (isFloor(addition.permission) || reachOf(other.permission).has(addition.permission));

export const grantsAfter = (
  grants: ReadonlyArray<TokenGrant>,
  rows: ReadonlyArray<Row>,
): ReadonlyArray<TokenGrant> => {
  const sent = rows.flatMap((row) => (row.kind === "add" && row.sent ? [row.change.addition] : []));
  const fresh = sent.filter(
    (addition) =>
      !sent.some((other) => carries(other, addition)) &&
      !grants.some((grant) => sameGrant(grant, addition)),
  );
  return [...grants, ...fresh.map(({ scope, permission }) => ({ scope, permission }))];
};
