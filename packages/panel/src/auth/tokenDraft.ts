import { BuiltInRoles } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { atLeast } from "../navigation/me.ts";
import type { Category, Level } from "../org/grid.ts";
import { isLevelGrant, type LevelGrant, NODE_SCOPE, type TokenGrant } from "./grants.ts";

type Levels = Schemas["Levels"];

export const NO_LEVELS: Levels = {
  console: "none",
  power: "none",
  data: "none",
  config: "none",
  network: "none",
  access: "none",
  node: "none",
};

/** What a token holds on one place, category by category: what one matrix tab edits. */
export interface ScopeDraft {
  readonly scope: string;
  readonly levels: Levels;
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

export const withScopeLevel = (
  draft: ScopeDraft,
  category: Category,
  level: Level,
): ScopeDraft => ({ scope: draft.scope, levels: { ...draft.levels, [category]: level } });

export const grantedOn = (draft: ScopeDraft): ReadonlyArray<Category> =>
  CATEGORIES.filter((category) => placed(draft.scope, draft.levels)[category] !== "none");

/** The level grants a token gets from its drafts: one per category it holds anything of. */
export const grantsOfDrafts = (drafts: ReadonlyArray<ScopeDraft>): ReadonlyArray<LevelGrant> =>
  drafts.flatMap((draft) =>
    grantedOn(draft).flatMap((category) => {
      const level = draft.levels[category];
      return level === "none" ? [] : [{ scope: draft.scope, category, level }];
    }),
  );

export interface Drafted {
  readonly drafts: ReadonlyArray<ScopeDraft>;
  /** Roles whose levels are unknown here: kept on the token as they are. */
  readonly kept: ReadonlyArray<TokenGrant>;
}

/**
 * A token's grants as one draft per place. A role is spread into its levels when they are known,
 * so the matrix shows what the token can do; the higher level wins where a role and a level meet.
 */
export const draftsOfGrants = (
  grants: ReadonlyArray<TokenGrant>,
  levelsOfRole: (scope: string, role: string) => Levels | undefined,
): Drafted => {
  const byScope = new Map<string, Levels>();
  const kept: Array<TokenGrant> = [];
  const raise = (scope: string, category: Category, level: Level) => {
    const held = byScope.get(scope) ?? NO_LEVELS;
    byScope.set(scope, { ...held, [category]: higher(held[category], level) });
  };
  for (const grant of grants) {
    if (isLevelGrant(grant)) {
      raise(grant.scope, grant.category, grant.level);
      continue;
    }
    const levels = levelsOfRole(grant.scope, grant.roleId);
    if (levels === undefined) {
      kept.push(grant);
      continue;
    }
    byScope.set(grant.scope, byScope.get(grant.scope) ?? NO_LEVELS);
    for (const category of CATEGORIES) raise(grant.scope, category, levels[category]);
  }
  return {
    drafts: [...byScope].map(([scope, levels]) => ({ scope, levels: placed(scope, levels) })),
    kept,
  };
};

/** Whether `draft` holds exactly what `levels` gives on its scope. */
export const holdsExactly = (draft: ScopeDraft, levels: Levels): boolean => {
  const want = placed(draft.scope, levels);
  const held = placed(draft.scope, draft.levels);
  return CATEGORIES.every((category) => want[category] === held[category]);
};

/** `draft` holding exactly what `levels` gives on its scope. */
export const filledWith = (draft: ScopeDraft, levels: Levels): ScopeDraft => ({
  scope: draft.scope,
  levels: placed(draft.scope, levels),
});

const builtInLevels = (id: BuiltInRoles.BuiltInRoleId): Levels =>
  BuiltInRoles.ALL_ROLES.find((role) => role.id === id)?.levels ?? NO_LEVELS;

/** A new token starts read-only: Viewer on `org`, else Node Viewer for who holds the Node category. */
export const startDrafts = (org: string | null, onNode: boolean): ReadonlyArray<ScopeDraft> =>
  org !== null
    ? [{ scope: `org:${org}`, levels: builtInLevels(BuiltInRoles.VIEWER_ROLE_ID) }]
    : onNode
      ? [{ scope: NODE_SCOPE, levels: builtInLevels(BuiltInRoles.NODE_VIEWER_ROLE_ID) }]
      : [];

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
