import type { Schemas } from "../api/client.ts";
import { atLeast } from "../navigation/me.ts";
import { type Category, type Level, NODE_BUILT_IN_ROLES, NODE_HOME } from "../org/grid.ts";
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

export const moveScope = (draft: ScopeDraft, scope: string): ScopeDraft => ({
  scope,
  levels: placed(scope, draft.levels),
});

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

export type PresetId = "operator" | "developer" | "viewer" | "custom";

export interface Preset {
  readonly id: PresetId;
  readonly label: string;
}

export const PRESETS: ReadonlyArray<Preset> = [
  { id: "operator", label: "Node operator" },
  { id: "developer", label: "Org developer" },
  { id: "viewer", label: "Read-only" },
  { id: "custom", label: "Custom" },
];

const NODE_OPERATOR =
  NODE_BUILT_IN_ROLES.find((role) => role.name === "Node Operator")?.levels ?? NO_LEVELS;

const DEVELOPER: Levels = {
  ...NO_LEVELS,
  console: "write",
  power: "write",
  data: "write",
  config: "write",
  network: "write",
  access: "read",
};

const VIEWER: Levels = {
  ...NO_LEVELS,
  console: "read",
  power: "read",
  data: "read",
  config: "read",
  network: "read",
  access: "read",
};

/**
 * What a preset drafts: Node operator is the Node Operator role on the node; the others act on
 * `org`. `undefined` when the preset needs an organisation and there is none.
 */
export const presetDrafts = (
  preset: Exclude<PresetId, "custom">,
  org: string | null,
): ReadonlyArray<ScopeDraft> | undefined => {
  if (preset === "operator") return [{ scope: NODE_HOME, levels: NODE_OPERATOR }];
  if (org === null) return undefined;
  return [{ scope: `org:${org}`, levels: preset === "developer" ? DEVELOPER : VIEWER }];
};

const DAY_MS = 86_400_000;

export type Expiry = "7" | "30" | "90" | "custom";

export const EXPIRIES: ReadonlyArray<{ readonly value: Expiry; readonly label: string }> = [
  { value: "7", label: "7d" },
  { value: "30", label: "30d" },
  { value: "90", label: "90d" },
  { value: "custom", label: "Custom" },
];

/** When a token expires: in a number of days, or at the start of a picked day; `null` if that is not ahead. */
export const expiresAtOf = (expiry: Expiry, day: string, now: number): string | null => {
  const at = expiry === "custom" ? Date.parse(`${day}T00:00`) : now + Number(expiry) * DAY_MS;
  return Number.isNaN(at) || at <= now ? null : new Date(at).toISOString();
};

/** `YYYY-MM-DD` of the day after `now`, in local time: the earliest a picked expiry can be. */
export const tomorrowOf = (now: number) => {
  const day = new Date(now + DAY_MS);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
};
