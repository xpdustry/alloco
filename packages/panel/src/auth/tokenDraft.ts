import { BuiltInRoles } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { atLeast } from "../navigation/me.ts";
import type { Category, Level } from "../org/grid.ts";
import { isLevelGrant, NODE_SCOPE, type Place, type TokenGrant } from "./grants.ts";

type Levels = Schemas["Levels"];

const NO_LEVELS: Levels = {
  console: "none",
  power: "none",
  data: "none",
  config: "none",
  network: "none",
  access: "none",
  node: "none",
};

/** What a token holds on one place, as the form keeps it: the role it follows and the levels beside. */
export interface ScopeDraft {
  readonly scope: string;
  /** The role the scope follows, by ID; `null` once its levels are set by hand. */
  readonly role: string | null;
  /** The levels held beside the role, or alone without one, as the token stores them. */
  readonly beside: Levels;
}

/** What a role gives on a scope now; `undefined` for one this person cannot list. */
export type LevelsOfRole = (scope: string, role: string) => Levels | undefined;

/** A draft as the form shows it, its role read from the live directory. */
export interface ShownScope extends ScopeDraft {
  /** What the role gives here now; `undefined` while it cannot be listed. */
  readonly roleLevels: Levels | undefined;
  /** What the token can do here: the role's levels, raised by any level held beside it. */
  readonly levels: Levels;
  /** The categories held beside the role: each is stored apart from it, whatever the role gives now. */
  readonly extras: ReadonlyArray<Category>;
}

const CATEGORIES: ReadonlyArray<Category> = [
  "node",
  "access",
  "config",
  "power",
  "data",
  "console",
  "network",
];

const higher = (a: Level, b: Level): Level => (atLeast(a, b) ? a : b);

/** The Node category is held on the node scope only: anywhere else it is dropped. */
const placed = (scope: string, levels: Levels): Levels =>
  scope === NODE_SCOPE ? levels : { ...levels, node: "none" };

const draftOf = (scope: string, role: string | null, beside: Levels): ScopeDraft => ({
  scope,
  role,
  beside: placed(scope, beside),
});

/** `draft` as the form shows it now: a role's levels are read live, never kept from when it opened. */
export const shownOf = (draft: ScopeDraft, levelsOfRole: LevelsOfRole): ShownScope => {
  const found = draft.role === null ? undefined : levelsOfRole(draft.scope, draft.role);
  const roleLevels = found === undefined ? undefined : placed(draft.scope, found);
  const levels = CATEGORIES.reduce(
    (held, category): Levels => ({
      ...held,
      [category]: higher(held[category], roleLevels?.[category] ?? "none"),
    }),
    draft.beside,
  );
  const extras =
    draft.role === null ? [] : CATEGORIES.filter((category) => draft.beside[category] !== "none");
  return { ...draft, roleLevels, levels, extras };
};

/** A scope that holds nothing yet. */
export const emptyDraft = (scope: string): ScopeDraft => draftOf(scope, null, NO_LEVELS);

/**
 * `shown` with `category` at `level`. Raising one keeps the role and holds the level beside it;
 * going below what the role gives sets the whole scope by hand, so the role no longer reaches it.
 * A role that cannot be listed stays: a level set there is held beside it.
 */
export const withScopeLevel = (shown: ShownScope, category: Category, level: Level): ScopeDraft => {
  const { role, roleLevels } = shown;
  if (role !== null && roleLevels === undefined) {
    return draftOf(shown.scope, role, { ...shown.beside, [category]: level });
  }
  if (role === null || roleLevels === undefined || !atLeast(level, roleLevels[category])) {
    return draftOf(shown.scope, null, { ...shown.levels, [category]: level });
  }
  const beside = level === roleLevels[category] ? "none" : level;
  return draftOf(shown.scope, role, { ...shown.beside, [category]: beside });
};

/** `scope` following `role` alone. */
export const filledWith = (scope: string, role: string): ScopeDraft =>
  draftOf(scope, role, NO_LEVELS);

export const grantedOn = (shown: ShownScope): ReadonlyArray<Category> =>
  CATEGORIES.filter((category) => placed(shown.scope, shown.levels)[category] !== "none");

/** The grants a token gets from its drafts: the role a scope follows, and one level per category held beside it. */
export const grantsOfDrafts = (drafts: ReadonlyArray<ScopeDraft>): ReadonlyArray<TokenGrant> =>
  drafts.flatMap((draft): ReadonlyArray<TokenGrant> => [
    ...(draft.role === null ? [] : [{ scope: draft.scope, roleId: draft.role }]),
    ...CATEGORIES.flatMap((category) => {
      const level = draft.beside[category];
      return level === "none" ? [] : [{ scope: draft.scope, category, level }];
    }),
  ]);

/**
 * A token's grants as one draft per place, so a scope the owner leaves alone keeps exactly what it
 * held: its role, read or not, and the levels beside it. The node keeps one role per place, the last.
 */
export const draftsOfGrants = (grants: ReadonlyArray<TokenGrant>): ReadonlyArray<ScopeDraft> => {
  const drafts = new Map<string, ScopeDraft>();
  for (const grant of grants) {
    const draft = drafts.get(grant.scope) ?? emptyDraft(grant.scope);
    drafts.set(
      grant.scope,
      isLevelGrant(grant)
        ? draftOf(grant.scope, draft.role, {
            ...draft.beside,
            [grant.category]: higher(draft.beside[grant.category], grant.level),
          })
        : { ...draft, role: grant.roleId },
    );
  }
  return [...drafts.values()];
};

/** The read-only role on `place`: Node Viewer on the node, Viewer anywhere else. */
export const viewerOn = (place: Pick<Place, "kind">) =>
  place.kind === "node" ? BuiltInRoles.NODE_VIEWER_ROLE_ID : BuiltInRoles.VIEWER_ROLE_ID;

/** Whether the owner may give a place's viewer role: `undefined` while the node has not said. */
export type MayView = (scope: string) => boolean | undefined;

/**
 * The widest of `roots` and the places below them where the owner may give a viewer role: a place
 * that answers no is looked into, once what it holds has loaded. `undefined` until all is known.
 */
const widest = (
  places: ReadonlyArray<Place>,
  roots: ReadonlyArray<Place>,
  mayView: MayView,
  settledUnder: (scope: string) => boolean,
): ReadonlyArray<Place> | undefined => {
  const found: Array<Place> = [];
  for (const place of roots) {
    const may = mayView(place.scope);
    if (may === undefined) return undefined;
    if (may) {
      found.push(place);
    } else if (place.kind !== "unit") {
      if (!settledUnder(place.scope)) return undefined;
      const below = places.filter((each) => each.within.at(-1) === place.scope);
      const held = widest(places, below, mayView, settledUnder);
      if (held === undefined) return undefined;
      found.push(...held);
    }
  }
  return found;
};

/**
 * Where a new token starts read-only: a viewer role on the widest places its owner holds, in `org`
 * first, else in any organisation, else on the node. Empty when they hold nothing it could read;
 * `undefined` while the node is still being asked.
 */
export const startDrafts = (
  places: ReadonlyArray<Place>,
  org: string | null,
  mayView: MayView,
  settledUnder: (scope: string) => boolean,
): ReadonlyArray<ScopeDraft> | undefined => {
  const orgs = places.filter((place) => place.kind === "org");
  const inOrg = orgs.filter((place) => place.org === org);
  const here = inOrg.length === 0 ? [] : widest(places, inOrg, mayView, settledUnder);
  if (here === undefined) return undefined;
  const held =
    here.length > 0
      ? here
      : widest(
          places,
          org === null ? orgs : orgs.filter((place) => place.org !== org),
          mayView,
          settledUnder,
        );
  if (held === undefined) return undefined;
  const node = places.find((place) => place.kind === "node");
  const onNode = held.length === 0 && node !== undefined ? mayView(node.scope) : false;
  if (onNode === undefined) return undefined;
  const start = onNode && node !== undefined ? [node] : held;
  return start.map((place) => filledWith(place.scope, viewerOn(place)));
};

/** Built-in roles never change, so nothing later can stop reaching a scope that leaves one. */
export const isBuiltInRole = (role: string) =>
  BuiltInRoles.ALL_ROLES.some((each) => each.id === role);

/** Mirrors the server's `Name`: what a token may be called, after trimming. */
export const MAX_TOKEN_NAME = 64;

const DAY_MS = 86_400_000;

export type Expiry = "7" | "30" | "90" | "never";

export const EXPIRIES: ReadonlyArray<{ readonly value: Expiry; readonly label: string }> = [
  { value: "7", label: "7d" },
  { value: "30", label: "30d" },
  { value: "90", label: "90d" },
  { value: "never", label: "Never" },
];

/** When a token expires: in a number of days, or never (`null`). */
export const expiresAtOf = (expiry: Expiry, now: number): string | null =>
  expiry === "never" ? null : new Date(now + Number(expiry) * DAY_MS).toISOString();
