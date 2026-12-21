/**
 * What an extension link does to a token, row by row. Every row's state is what the token's grants
 * give on all of the asked place with the ticked rows beside them, by the rule the node decides
 * with, so the page shows ticked exactly what the token will hold once the owner approves.
 */
import { Permissions, Places, type TokenExtension } from "@alloco/contract/pure";

import { isPermissionGrant, NODE_SCOPE, type Place as Listed, type TokenGrant } from "./grants.ts";
import type { PermissionsOfRole } from "./tokenDraft.ts";

type Addition = TokenExtension.Addition;
type Permission = Permissions.PermissionId;
type Place = Places.Place;

const idOf = (scope: string) => scope.slice(scope.indexOf(":") + 1);

/**
 * `scope` as the node places it, from the places the directory lists. One it does not list, gone
 * or out of sight, sits alone under the node: the page cannot say what holds it, so it counts
 * only a grant on it or on the node as reaching it.
 */
export const placeOf = (places: ReadonlyArray<Listed>, scope: string): Place => {
  if (scope === NODE_SCOPE) return { kind: "node" };
  const id = idOf(scope);
  const listed = places.find((place) => place.scope === scope);
  if (listed === undefined) {
    if (scope.startsWith("org:")) return { kind: "org", org: id };
    // Named by the scope itself, no organisation or project holds it.
    if (scope.startsWith("project:")) return { kind: "project", org: scope, project: id };
    return { kind: "unit", org: scope, project: scope, unit: id };
  }
  if (listed.kind === "node" || listed.kind === "org") return placeOf([], scope);
  if (listed.kind === "project") return { kind: "project", org: listed.org, project: id };
  const project = listed.within.find((each) => each.startsWith("project:")) ?? scope;
  return { kind: "unit", org: listed.org, project: idOf(project), unit: id };
};

/** What the token holds now, and where each scope sits. */
export interface Ground {
  readonly placeOf: (scope: string) => Place;
  /** The token's grants, a role it cannot read giving nothing beyond any access there. */
  readonly held: ReadonlyArray<Places.Grant>;
  /** The same, a role it cannot read giving everything: what the token may hold already. */
  readonly mayHold: ReadonlyArray<Places.Grant>;
}

const NOTHING: ReadonlySet<Permission> = new Set();
const EVERYTHING: ReadonlySet<Permission> = new Set(Permissions.PERMISSION_IDS);

/** Lays the token's `grants` on their places, each permission with all it includes. */
export const groundOf = (
  grants: ReadonlyArray<TokenGrant>,
  permissionsOfRole: PermissionsOfRole,
  placeIn: (scope: string) => Place,
): Ground => {
  // Every row asks where several scopes sit, on every render: each is looked up once.
  const placed = new Map<string, Place>();
  const at = (scope: string) => {
    const found = placed.get(scope) ?? placeIn(scope);
    placed.set(scope, found);
    return found;
  };
  const read = (unread: ReadonlySet<Permission>) =>
    grants.map((grant): Places.Grant => ({
      place: at(grant.scope),
      permissions: isPermissionGrant(grant)
        ? Permissions.closed([grant.permission])
        : Permissions.closed(permissionsOfRole(grant.scope, grant.roleId) ?? unread),
    }));
  return { placeOf: at, held: read(NOTHING), mayHold: read(EVERYTHING) };
};

/**
 * What one asked permission does to the token: `new` where it does not hold it there, `held`
 * where it does already. `unknown` under a role this person cannot read, which may give it or not.
 */
export interface Change {
  readonly addition: Addition;
  readonly state: "new" | "held" | "unknown";
  /** The asked permissions on its place it comes with; empty when it was asked itself. */
  readonly with: ReadonlyArray<Permission>;
}

/** One addition's key: a permission on a place. */
export const slotOf = (addition: Addition) => `${addition.permission}@${addition.scope}`;

/** `permission` and all it includes: what granting it really adds. */
const reachOf = (permission: Permission): ReadonlySet<Permission> =>
  new Set([permission, ...Permissions.closed([permission])]);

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

/**
 * Whether `grants` give `addition` already, on its place and all inside it: what a grant of it
 * would add nothing to. A floor comes with any grant on the place or above it. Seeing a place from
 * inside it is not that: a token on one server sees its organisation, not the organisation's other
 * servers, which the organisation's floor would show it.
 */
const holdsOn = (ground: Ground, grants: ReadonlyArray<Places.Grant>, addition: Addition) =>
  Places.holdsThroughout(grants, addition.permission, ground.placeOf(addition.scope));

/** An extension link's additions over the token's grants, as the node would decide each. */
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
    // What comes with an asked permission and is held already says nothing worth a row.
    if (state === "held" && entry.with.length > 0) return [];
    return [{ addition: entry.addition, state, with: entry.with }];
  });

/** What brings a ticked row along, and where its place stands from the row's. */
export interface Bringer {
  readonly change: Change;
  /** On the row's own place, or on one holding it. */
  readonly from: "here" | "above";
}

export type Row =
  | {
      readonly kind: "add";
      readonly change: Change;
      /** Ticked: the token holds it once the sent rows are approved. */
      readonly picked: boolean;
      /** Its own pick, sent as a grant. */
      readonly sent: boolean;
      /** What brings it, which locks it ticked: unticking it would leave it held. */
      readonly by: Bringer | null;
      /** The asked permissions it comes with, but those unticked: it was refused with them. */
      readonly with: ReadonlyArray<Permission>;
    }
  | { readonly kind: "checking" | "held" | "above"; readonly change: Change };

const grantOf = (ground: Ground, change: Change): Places.Grant => ({
  place: ground.placeOf(change.addition.scope),
  permissions: Permissions.closed([change.addition.permission]),
});

const isFloor = (permission: Permission) => Permissions.permissionOf(permission).floor;

const DEPTH: Readonly<Record<Place["kind"], number>> = { node: 0, org: 1, project: 2, unit: 3 };

/**
 * The order floors stand for one another in: what is sent before what is not, then the outermost
 * place, then the catalog. Of floors that bring each other, the first stays free and the rest are
 * locked behind it, so they can still be left out together.
 */
const standingOf = (ground: Ground, offered: ReadonlyArray<Change>, sent: ReadonlySet<string>) => {
  // Each part is below a thousand: a link asks at most `MAX_ADDITIONS`, each with what it includes.
  const key = (change: Change) =>
    [
      sent.has(slotOf(change.addition)) ? 0 : 1,
      DEPTH[ground.placeOf(change.addition.scope).kind],
      Permissions.FLOOR.indexOf(change.addition.permission) + 1,
      offered.indexOf(change),
    ].reduce((sum, part) => sum * 1000 + part, 0);
  const ranked = offered.toSorted((a, b) => key(a) - key(b));
  return (change: Change) => ranked.indexOf(change);
};

/**
 * Whether unticking `gone` unticks `other` with it, as the outline does: a permission on the same
 * place that includes it, or a floor behind it that would bring it back.
 */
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

/** What unticking `change` leaves out of `sent`: it, and all tied to it, as far as that goes. */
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

/** The nearest of `sent` that alone brings `change`: its own place, then the closest around it. */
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

/** What a choice is made over: the rows on offer, which are sent, and how floors stand. */
const choiceOf = (
  ground: Ground,
  offered: ReadonlyArray<Change>,
  unpicked: ReadonlySet<string>,
) => {
  const sent = offered.filter((change) => !unpicked.has(slotOf(change.addition)));
  const rank = standingOf(ground, offered, new Set(sent.map((change) => slotOf(change.addition))));
  return { sent, rank };
};

/**
 * The page's rows: each change as `kindOf` says, ticked where the token will hold it once the rows
 * not `unpicked` are sent, and locked where unticking it would leave it held. What comes with an
 * asked permission is listed only while that one may still be added.
 */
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

/** The asked permissions `row` says it comes with: on a row that can be picked, the ticked ones. */
export const comingWith = (row: Row): ReadonlyArray<Permission> =>
  row.kind === "add" ? row.with : row.change.with;

/** What the owner made of the page's rows so far, each by its slot. */
export interface Choice {
  /** Unticked, by hand or with what was: not sent. */
  readonly unpicked: ReadonlySet<string>;
  /** Ticked by hand: chosen in its own right, whatever brought it first. */
  readonly chosen: ReadonlySet<string>;
}

/** Every row ticked as the link asks, none by hand. */
export const UNTOUCHED: Choice = { unpicked: new Set(), chosen: new Set() };

/**
 * What of `sent` nothing still stands for: it came with an asked permission that is no longer
 * ticked, was not ticked by hand, and nothing asked or ticked by hand includes it.
 */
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

/**
 * What the owner's choice is once `change` is ticked or not, by the rule the outline follows:
 * ticking one ticks what it includes on its place, and unticking one unticks all tied to it and
 * what came along only with what is now unticked. A row ticked by hand falls only with something
 * it needs.
 */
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
  // One still being checked stands for what it brings: whether it may be given is not known yet.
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

/** Whether granting `other` grants `addition` too, on the same place: it includes it, or brings the floor. */
const carries = (other: Addition, addition: Addition) =>
  other.scope === addition.scope &&
  other.permission !== addition.permission &&
  !isFloor(other.permission) &&
  (isFloor(addition.permission) || reachOf(other.permission).has(addition.permission));

/**
 * The token's grants once approved: the ones it has, with the sent rows beside them. A row another
 * one sent on its place carries needs no grant of its own: running commands is one, not seven.
 */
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
