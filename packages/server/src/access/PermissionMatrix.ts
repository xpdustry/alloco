/**
 * Levels, as roles are still stored and the API still speaks them: each turns into the permissions
 * it came to, `PermissionRules` decides on those, and what it refuses is said in levels again.
 */
import type { Access, Ids } from "@alloco/contract";
import { Permissions } from "@alloco/contract/pure";
import * as Arr from "effect/Array";

import * as PermissionRules from "./PermissionRules.ts";
import { NODE, type Place } from "./Places.ts";

export { bindsRecipePolicy, type Reach, weighsCustomUnit } from "./PermissionRules.ts";
export { covers, NODE, type Place, scopeOf, touches } from "./Places.ts";

type Category = Access.Category;
type Level = Access.Level;
type Levels = Access.Levels;
type Action = Access.Action;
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

const CATEGORY_IDS: ReadonlyArray<Category> = [
  "console",
  "power",
  "data",
  "config",
  "network",
  "access",
  "node",
];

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

type Cell = readonly [Category, Access.GrantedLevel];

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

const SETS = new Map<string, ReadonlySet<Permission>>();

/**
 * The permissions a role with `levels` holds. A floor permission is in no set: it comes with any
 * grant at all. One set stands for all roles with the same levels: every decision turns its
 * grants, and most hold a built-in role.
 */
export const permissionsOf = (levels: Levels): ReadonlySet<Permission> => {
  const key = Arr.join(
    Arr.map(CATEGORY_IDS, (category) => clamp(category, levels[category])),
    " ",
  );
  const known = SETS.get(key);
  if (known !== undefined) return known;
  const held = new Set(
    Arr.filter(Permissions.PERMISSION_IDS, (id) => {
      const [category, level] = WAS[id];
      return (
        !Permissions.permissionOf(id).floor &&
        rank(clamp(category, levels[category])) >= rank(level)
      );
    }),
  );
  SETS.set(key, held);
  return held;
};

/** A role's levels on a place, or one category at one level there with every other at `none`. */
export interface Grant {
  readonly place: Place;
  readonly levels: Levels;
}

/** What a person or a token holds. */
export interface Holder {
  readonly grants: ReadonlyArray<Grant>;
}

const grantOf = (grant: Grant): PermissionRules.Grant => ({
  place: grant.place,
  permissions: permissionsOf(grant.levels),
});

const turn = (holder: Holder): PermissionRules.Holder => ({
  grants: Arr.map(holder.grants, grantOf),
});

/** Whether `holder` is a member at `target`: a grant there, above or below it. */
export const sees = (holder: Holder, target: Place): boolean =>
  PermissionRules.sees(turn(holder), target);

const highest = (levels: ReadonlyArray<Level>): Level =>
  Arr.reduce(levels, "none" satisfies Level, (most: Level, level) =>
    rank(level) > rank(most) ? level : most,
  );

/**
 * Computes the highest level covering `target`, floored at the category floor when `holder` sees
 * `target`. The node has no floor: whoever holds something inside it reads nothing of the node.
 */
export const levelOn = (holder: Holder, category: Category, target: Place): Level => {
  const turned = turn(holder);
  return highest(
    Arr.flatMap(Permissions.PERMISSION_IDS, (id) =>
      WAS[id][0] === category && PermissionRules.holds(turned, id, target) ? [WAS[id][1]] : [],
    ),
  );
};

export const can = (holder: Holder, category: Category, level: Level, target: Place): boolean =>
  rank(levelOn(holder, category, target)) >= rank(level);

/** What `holder` holds on the node itself, and so on everything in it. */
export const nodeLevels = (holder: Holder): Levels => ({
  console: levelOn(holder, "console", NODE),
  power: levelOn(holder, "power", NODE),
  data: levelOn(holder, "data", NODE),
  config: levelOn(holder, "config", NODE),
  network: levelOn(holder, "network", NODE),
  access: levelOn(holder, "access", NODE),
  node: levelOn(holder, "node", NODE),
});

export type Need =
  | {
      readonly kind: "level";
      readonly category: Category;
      readonly level: Level;
      readonly place: Place;
      readonly ceiling: boolean;
    }
  | { readonly kind: "membership"; readonly place: Place }
  | { readonly kind: "person" };

export const coversRole = (holder: Holder, levels: Levels, place: Place): boolean =>
  PermissionRules.coversRole(turn(holder), permissionsOf(levels), place);

export const canGrantRoleOnScope = (holder: Holder, levels: Levels, place: Place): boolean =>
  PermissionRules.canGrantRoleOnScope(turn(holder), permissionsOf(levels), place);

export type Facts = PermissionRules.FactsOf<Grant>;

const factsOf = (facts: Facts): PermissionRules.Facts => ({
  ...facts,
  handed: facts.handed === undefined ? undefined : Arr.map(facts.handed, grantOf),
  letIn: facts.letIn === undefined ? undefined : Arr.map(facts.letIn, grantOf),
});

/** One level per category: the highest any of `named` was, in the order categories are listed. */
const levelsOf = <T extends { readonly permission: Permission }, R>(
  named: ReadonlyArray<T>,
  make: (category: Category, level: Access.GrantedLevel, first: T) => R,
): ReadonlyArray<R> =>
  Arr.flatMap(CATEGORY_IDS, (category) => {
    const within = Arr.filter(named, ({ permission }) => WAS[permission][0] === category);
    const top = Arr.reduce(within, within[0], (most, each) =>
      most !== undefined && rank(WAS[most.permission][1]) >= rank(WAS[each.permission][1])
        ? most
        : each,
    );
    return top === undefined ? [] : [make(category, WAS[top.permission][1], top)];
  });

/** What is handed out, one run per grant in the order they were handed: a level says each apart. */
const perGrant = <T extends { readonly handed: number | null }>(
  named: ReadonlyArray<T>,
): ReadonlyArray<ReadonlyArray<T>> => {
  const runs: Array<Array<T>> = [];
  let last: number | null = null;
  for (const each of named) {
    if (each.handed === null) continue;
    if (each.handed !== last) runs.push([]);
    last = each.handed;
    runs.at(-1)?.push(each);
  }
  return runs;
};

type PermissionNeed = Extract<PermissionRules.Need, { readonly kind: "permission" }>;

export const needsOf = (action: Action, facts: Facts): ReadonlyArray<Need> | undefined => {
  const needs = PermissionRules.needsOf(action, factsOf(facts));
  if (needs === undefined) return undefined;
  return [
    ...Arr.flatMap(needs, (need): ReadonlyArray<Need> => {
      if (need.kind !== "permission") return [need];
      if (need.handed !== null) return [];
      const [category, level] = WAS[need.permission];
      return [{ kind: "level", category, level, place: need.place, ceiling: false }];
    }),
    ...Arr.flatMap(
      perGrant(Arr.filter(needs, (need): need is PermissionNeed => need.kind === "permission")),
      (run) =>
        levelsOf(run, (category, level, { place }): Need => ({
          kind: "level",
          category,
          level,
          place,
          ceiling: true,
        })),
    ),
  ];
};

type TokenSubject = {
  readonly kind: "token";
  readonly own: Holder;
  readonly owner: Holder;
};

/** A token is allowed only what both it and its owner hold, as its owner's rights stand now. */
export type Subject = { readonly kind: "person"; readonly holder: Holder } | TokenSubject;

const subjectOf = (subject: Subject): PermissionRules.Subject =>
  subject.kind === "person"
    ? { kind: "person", holder: turn(subject.holder) }
    : { kind: "token", own: turn(subject.own), owner: turn(subject.owner) };

export interface Decision {
  readonly status: "allow" | "deny";
  readonly reason: string | null;
  readonly missing: ReadonlyArray<Access.MissingRight>;
  /** Denial reason: `target` (missing/unseen), `ceiling` (grant ceiling exceeded), or `rights` (missing permission). */
  readonly cause: "target" | "ceiling" | "rights" | null;
  /**
   * Set on a token denied what its owner may do: the levels that, granted to the token, would let
   * the call through.
   */
  readonly extend?: ReadonlyArray<Access.TokenLevelGrant> | undefined;
}

export const NO_TARGET: Decision = {
  status: "deny",
  reason: "The target does not exist.",
  missing: [],
  cause: "target",
};

type LevelRight = Extract<Access.MissingRight, { readonly kind: "level" }> & {
  readonly level: Access.GrantedLevel;
};

type Lacked = Extract<PermissionRules.Missing, { readonly kind: "permission" }>;

/**
 * What a refusal lacks, in levels: what the call itself takes as it was asked, then for each grant
 * it would hand out, one level per category.
 */
const missingOf = (
  missing: ReadonlyArray<PermissionRules.Missing>,
): ReadonlyArray<Access.MissingRight | LevelRight> => [
  ...Arr.flatMap(missing, (lacked): ReadonlyArray<Access.MissingRight | LevelRight> => {
    if (lacked.kind !== "permission") return [lacked];
    if (lacked.handed !== null) return [];
    const [category, level] = WAS[lacked.permission];
    return [{ kind: "level", category, level, scope: lacked.scope }];
  }),
  ...Arr.flatMap(
    perGrant(Arr.filter(missing, (lacked): lacked is Lacked => lacked.kind === "permission")),
    (run) =>
      levelsOf(run, (category, level, { scope }): LevelRight => ({
        kind: "level",
        category,
        level,
        scope,
      })),
  ),
];

const isLevel = (right: Access.MissingRight | LevelRight): right is LevelRight =>
  right.kind === "level" && right.level !== "none";

const back = (decision: PermissionRules.Decision): Decision => {
  const missing = missingOf(decision.missing);
  const said = {
    status: decision.status,
    reason: decision.reason,
    missing,
    cause: decision.cause,
  };
  if (!("extend" in decision)) return said;
  return {
    ...said,
    // An extension is offered only when it names all that is missing, so the two say the same.
    extend:
      decision.extend === undefined
        ? undefined
        : Arr.map(Arr.filter(missing, isLevel), ({ category, level, scope }) => ({
            category,
            level,
            scope,
          })),
  };
};

export const decide = (subject: Subject, action: Action, facts: Facts): Decision =>
  back(PermissionRules.decide(subjectOf(subject), action, factsOf(facts)));

/** Computes the effective reach of `subject` on `target` (for tokens, the minimum of token and owner reach). */
export const reach = (subject: Subject, target: Place): PermissionRules.Reach =>
  PermissionRules.reach(subjectOf(subject), target);

/** The organisations `subject` is a member of: a token's within its owner's. */
export const organisationsSeen = (subject: Subject): "all" | ReadonlySet<Ids.OrgId> =>
  PermissionRules.organisationsSeen(subjectOf(subject));

/**
 * Organisations whose rights changes can alter what `subject` may do or is told: for a token, its
 * owner's too, since they decide what a refusal offers to extend.
 */
export const organisationsAffecting = (subject: Subject): "all" | ReadonlySet<Ids.OrgId> =>
  PermissionRules.organisationsAffecting(subjectOf(subject));
