import { BuiltInRoles } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { atLeast } from "../navigation/me.ts";
import type { Category, Level } from "../org/grid.ts";
import { isLevelGrant, NODE_SCOPE, type TokenGrant } from "./grants.ts";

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

/** A new token starts read-only: Viewer on `org`, else Node Viewer for who holds the Node category. */
export const startDrafts = (org: string | null, onNode: boolean): ReadonlyArray<ScopeDraft> =>
  org !== null
    ? [filledWith(`org:${org}`, BuiltInRoles.VIEWER_ROLE_ID)]
    : onNode
      ? [filledWith(NODE_SCOPE, BuiltInRoles.NODE_VIEWER_ROLE_ID)]
      : [];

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
