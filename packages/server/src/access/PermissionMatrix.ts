/** Pure permission-matrix evaluator: role levels, scope containment, and action authorization rules. */
import { Access, type Ids } from "@alloco/contract";
import * as Arr from "effect/Array";

type Category = Access.Category;
type Level = Access.Level;
type Levels = Access.Levels;
type Action = Access.Action;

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

const maxLevel = (a: Level, b: Level): Level => (rank(a) >= rank(b) ? a : b);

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

/** A place inside an organisation. */
export type TenantPlace =
  | { readonly kind: "org"; readonly org: Ids.OrgId }
  | { readonly kind: "project"; readonly org: Ids.OrgId; readonly project: Ids.ProjectId }
  | {
      readonly kind: "unit";
      readonly org: Ids.OrgId;
      readonly project: Ids.ProjectId;
      readonly unit: Ids.UnitId;
    };

/** The node holds every organisation, an organisation its projects, a project its servers. */
export type Place = { readonly kind: "node" } | TenantPlace;

export const NODE: Place = { kind: "node" };

export const scopeOf = (place: Place): Access.Scope => {
  if (place.kind === "node") return Access.NODE_SCOPE;
  if (place.kind === "org") return Access.orgScope(place.org);
  return place.kind === "project"
    ? Access.projectScope(place.project)
    : Access.unitScope(place.unit);
};

/** The organisation `place` is in; the node itself for the node, which is in none. */
const orgOf = (place: Place): Place =>
  place.kind === "node" ? place : { kind: "org", org: place.org };

const projectOf = (place: Place): Place | undefined =>
  place.kind === "node" || place.kind === "org"
    ? undefined
    : { kind: "project", org: place.org, project: place.project };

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

/** A role's levels on a place, or one category at one level there with every other at `none`. */
export interface Grant {
  readonly place: Place;
  readonly levels: Levels;
}

/** What a person or a token holds. */
export interface Holder {
  readonly grants: ReadonlyArray<Grant>;
}

/** Whether `holder` is a member at `target`: a grant there, above or below it. */
export const sees = (holder: Holder, target: Place): boolean =>
  Arr.some(holder.grants, (grant) => touches(grant.place, target));

/**
 * Computes the highest level covering `target`, floored at the category floor when `holder` sees
 * `target`. The node has no floor: whoever holds something inside it reads nothing of the node.
 */
export const levelOn = (holder: Holder, category: Category, target: Place): Level => {
  const held = Arr.reduce(holder.grants, "none" satisfies Level, (level: Level, grant) =>
    covers(grant.place, target) ? maxLevel(level, clamp(category, grant.levels[category])) : level,
  );
  return target.kind !== "node" && sees(holder, target)
    ? maxLevel(held, CATEGORIES[category].floor)
    : held;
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

type LevelNeed = Extract<Need, { readonly kind: "level" }>;

const meets = (holder: Holder, need: Need): boolean => {
  switch (need.kind) {
    case "level":
      return can(holder, need.category, need.level, need.place);
    case "membership":
      return sees(holder, need.place);
    case "person":
      return true;
  }
};

const ceilingNeeds = (handed: ReadonlyArray<Grant>): ReadonlyArray<Need> =>
  Arr.flatMap(handed, ({ levels, place }) =>
    Arr.flatMap(CATEGORY_IDS, (category): ReadonlyArray<Need> => {
      const level = clamp(category, levels[category]);
      return level === "none" ? [] : [{ kind: "level", category, level, place, ceiling: true }];
    }),
  );

export const coversRole = (holder: Holder, levels: Levels, place: Place): boolean =>
  Arr.every(ceilingNeeds([{ place, levels }]), (need) => meets(holder, need));

/**
 * The Access level that hands out roles on `place`. On the node a role reaches every organisation
 * and the node itself, so it takes the level above the one an organisation asks.
 */
const grantingLevel = (place: Place): Level => (place.kind === "node" ? "full" : "write");

export const canGrantRoleOnScope = (holder: Holder, levels: Levels, place: Place): boolean =>
  can(holder, "access", grantingLevel(place), place) && coversRole(holder, levels, place);

type On = "target" | "project" | "org" | "origin" | "mounters" | "node";

interface Rule {
  readonly who?: "person" | "member";
  readonly needs?: ReadonlyArray<readonly [Category, Level, On]>;
  /** Enforces the grant ceiling: every handed-out level must fit within the actor's own rights. */
  readonly ceiling?: true;
  /** Hands out or takes roles: on the node its Access need is `grantingLevel`'s. */
  readonly grants?: true;
  /** Restricts the action to unit targets; non-unit targets evaluate as `NO_TARGET`. */
  readonly unitOnly?: true;
  /** Runs a workload that is not a recipe: an organisation that only runs recipes refuses it to everyone. */
  readonly custom?: true;
  /** Extra needs when the target server runs no recipe (`Facts.customUnit`). */
  readonly customUnitNeeds?: ReadonlyArray<readonly [Category, Level, On]>;
}

/**
 * A person's own account: its sessions, its tokens and the invites it takes. A token never acts
 * here, whatever it holds, so none can mint another or widen itself.
 */
const PERSON: Rule = { who: "person" };
const on = (category: Category, level: Level, where: On = "target"): Rule => ({
  needs: [[category, level, where]],
});
const onUnit = (category: Category, level: Level, where: On = "target"): Rule => ({
  ...on(category, level, where),
  unitOnly: true,
});
/** The node's own: its health, settings, updates, organisations and recipes. */
const node = (level: Level): Rule => on("node", level, "node");
/** The people on the node, whatever organisation they are in. */
const people = (level: Level): Rule => on("access", level, "node");

const ACTION_RULES: { readonly [A in Action]: Rule } = {
  "node.settings.update": node("full"),
  "node.health.read": node("read"),
  "node.operations.read": node("read"),
  "node.alerts.update": node("write"),
  "recipe.write": node("write"),
  "org.create": node("write"),
  "org.read": { who: "member" },
  "org.update": on("config", "full", "org"),
  "org.delete": node("full"),
  "org.setBudget": node("write"),
  "org.addPortRange": node("write"),
  "org.releasePortRange": node("write"),
  "org.setPortRanges": node("write"),
  "org.setRecipePolicy": node("write"),
  "org.setDomainVerification": node("full"),
  "role.list": on("access", "read", "org"),
  "role.create": { ...on("access", "write", "org"), grants: true },
  "role.update": { ...on("access", "write", "org"), grants: true, ceiling: true },
  "role.delete": { ...on("access", "write", "org"), grants: true },
  "member.list": on("access", "read"),
  "member.grant": { ...on("access", "write"), grants: true, ceiling: true },
  "member.update": {
    needs: [
      ["access", "write", "target"],
      ["access", "write", "origin"],
    ],
    grants: true,
    ceiling: true,
  },
  "member.remove": { ...on("access", "write"), grants: true },
  "invite.list": on("access", "read"),
  "invite.create": { ...on("access", "write"), grants: true, ceiling: true },
  "invite.withdraw": { ...on("access", "write"), grants: true },
  "invite.accept": PERSON,
  "session.revoke": PERSON,
  "pin.update": PERSON,
  "token.list": PERSON,
  "token.mint": { ...PERSON, ceiling: true },
  "token.update": { ...PERSON, ceiling: true },
  "token.revoke": PERSON,
  "share.list": { who: "member" },
  "share.create": on("access", "write"),
  "share.revoke": on("access", "write"),
  "project.create": on("config", "full", "org"),
  "project.update": on("config", "write"),
  "project.delete": on("config", "full", "org"),
  // A recipe server needs only Configuration write; anything else also checks `unit.custom`.
  "unit.create": on("config", "write", "project"),
  "unit.custom": { ...on("config", "full", "project"), custom: true },
  "unit.update": onUnit("config", "write"),
  "unit.delete": {
    ...onUnit("config", "write", "project"),
    customUnitNeeds: [["config", "full", "project"]],
  },
  // Whoever may publish a server's port to the internet may reach it privately through the node.
  "unit.forward": onUnit("network", "write"),
  "volume.create": on("config", "write", "project"),
  "volume.update": on("config", "write", "project"),
  // A shorter retention has the scheduler prune backups, as surely as `backup.delete` does.
  "volume.setBackupPolicy": on("data", "full", "project"),
  "volume.delete": on("data", "full", "project"),
  "volume.restore": {
    needs: [
      ["data", "full", "project"],
      ["power", "write", "mounters"],
    ],
  },
  "backup.list": on("data", "read"),
  "backup.create": on("data", "write"),
  "backup.delete": on("data", "full"),
  "backup.download": on("data", "write"),
  // Weighed as `org.update` is for a role; the scheduler prunes every volume on the policy by it.
  "backupPolicy.update": on("config", "full", "org"),
  "backupPolicy.delete": on("config", "full", "org"),
  "build.list": on("config", "read"),
  "build.create": { ...on("config", "full", "project"), custom: true },
  "build.cancel": on("config", "full", "project"),
  "console.read": onUnit("console", "read"),
  "console.write": onUnit("console", "write"),
  // A command in the container reads its environment's secrets and writes its volumes, and runs
  // what no recipe vetted.
  "console.exec": {
    unitOnly: true,
    custom: true,
    needs: [
      ["console", "write", "target"],
      ["data", "write", "target"],
      ["config", "write", "target"],
    ],
  },
  "power.read": onUnit("power", "read"),
  "power.start": onUnit("power", "write"),
  "power.stop": onUnit("power", "write"),
  "power.restart": onUnit("power", "write"),
  "power.redeploy": onUnit("power", "write"),
  "power.update": onUnit("power", "write"),
  "power.startNew": on("power", "write", "project"),
  // Acknowledging or resolving an alert: whoever operates what it is filed on.
  "alert.update": on("power", "write"),
  "files.read": onUnit("data", "read"),
  "files.write": onUnit("data", "write"),
  "files.remove": onUnit("data", "write"),
  "files.saveAndRestart": {
    unitOnly: true,
    needs: [
      ["data", "write", "target"],
      ["power", "write", "target"],
    ],
  },
  "config.read": on("config", "read"),
  "config.write": on("config", "write"),
  // Whoever may write a secret may read it back, a token included.
  "secret.reveal": on("config", "write"),
  "network.read": on("network", "read"),
  "network.write": on("network", "write"),
  "gateway.reconcile": node("write"),
  "access.read": on("access", "read"),
  "person.list": people("read"),
  "person.create": people("write"),
  "person.update": people("write"),
  // A new password is a way in as that person: it takes covering all they hold, and being a person.
  // A token may make new people, never become one who exists already.
  "person.resetPassword": { ...people("full"), ...PERSON, ceiling: true },
  // Seeing the node as them shows all they can see, so it takes what a way in as them does.
  "person.view": { ...people("full"), ...PERSON, ceiling: true },
  "person.revokeSessions": people("write"),
  "system.read": node("read"),
  "system.update": node("full"),
  "system.builds.read": node("read"),
  "system.builds.update": node("write"),
  "systemBackup.create": node("full"),
  "systemBackup.delete": node("full"),
};

export interface Facts {
  readonly place?: Place | undefined;
  /** Further targets of the same call: each needs what `place` does. */
  readonly alsoPlaces?: ReadonlyArray<Place> | undefined;
  /** Alternative place that independently authorizes the action (e.g. receiving org on `share.revoke`). */
  readonly altPlace?: Place | undefined;
  readonly origin?: Place | undefined;
  readonly mounters?: ReadonlyArray<Place> | undefined;
  /** Grants the action hands out: checked against the actor's ceiling, on places the actor must see. */
  readonly handed?: ReadonlyArray<Grant> | undefined;
  /**
   * What the person the action lets in as holds: checked against the actor's ceiling. The call
   * never named these places, so not seeing them is no reason to call its target missing.
   */
  readonly letIn?: ReadonlyArray<Grant> | undefined;
  /** The target's organisation only runs recipes; resolved only for `custom` rules. */
  readonly recipesOnly?: boolean | undefined;
  /** The target server runs no recipe; resolved only for rules with `customUnitNeeds`. */
  readonly customUnit?: boolean | undefined;
}

/** Returns true if deciding `action` needs `Facts.recipesOnly`. */
export const bindsRecipePolicy = (action: Action): boolean => ACTION_RULES[action].custom === true;

/** Returns true if deciding `action` needs `Facts.customUnit`. */
export const weighsCustomUnit = (action: Action): boolean =>
  ACTION_RULES[action].customUnitNeeds !== undefined;

const placesOn = (where: On, facts: Facts): ReadonlyArray<Place> | undefined => {
  if (where === "node") return [NODE];
  if (where === "mounters") return facts.mounters ?? [];
  if (where === "origin") return facts.origin === undefined ? [] : [facts.origin];
  if (facts.place === undefined) return undefined;
  if (where === "target") return [facts.place, ...(facts.alsoPlaces ?? [])];
  const place = where === "org" ? orgOf(facts.place) : projectOf(facts.place);
  return place === undefined ? undefined : [place];
};

const whoNeeds = (who: Rule["who"], facts: Facts): ReadonlyArray<Need> | undefined => {
  if (who === undefined) return [];
  if (who === "person") return [{ kind: "person" }];
  return facts.place === undefined ? undefined : [{ kind: "membership", place: facts.place }];
};

const levelNeeds = (
  needs: NonNullable<Rule["needs"]>,
  grants: boolean,
  facts: Facts,
): ReadonlyArray<Need> | undefined => {
  const levels: Array<Need> = [];
  for (const [category, level, where] of needs) {
    const places = placesOn(where, facts);
    if (places === undefined) return undefined;
    levels.push(
      ...Arr.map(places, (place): Need => ({
        kind: "level",
        category,
        level: grants && category === "access" ? grantingLevel(place) : level,
        place,
        ceiling: false,
      })),
    );
  }
  return levels;
};

export const needsOf = (action: Action, facts: Facts): ReadonlyArray<Need> | undefined => {
  const rule = ACTION_RULES[action];
  const who = whoNeeds(rule.who, facts);
  const levels = levelNeeds(
    [...(rule.needs ?? []), ...(facts.customUnit === true ? (rule.customUnitNeeds ?? []) : [])],
    rule.grants === true,
    facts,
  );
  const misplaced = rule.unitOnly === true && facts.place?.kind !== "unit";
  if (who === undefined || levels === undefined || misplaced) return undefined;
  const within = [...(facts.handed ?? []), ...(facts.letIn ?? [])];
  return [...who, ...levels, ...(rule.ceiling === true ? ceilingNeeds(within) : [])];
};

type TokenSubject = {
  readonly kind: "token";
  readonly own: Holder;
  readonly owner: Holder;
};

/** A token is allowed only what both it and its owner hold, as its owner's rights stand now. */
export type Subject = { readonly kind: "person"; readonly holder: Holder } | TokenSubject;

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

const missingOf = (need: Need): Access.MissingRight => {
  switch (need.kind) {
    case "level":
      return {
        kind: "level",
        category: need.category,
        level: need.level,
        scope: scopeOf(need.place),
      };
    case "membership":
      return { kind: "membership", scope: scopeOf(need.place) };
    case "person":
      return { kind: "person" };
  }
};

const ALLOW: Decision = { status: "allow", reason: null, missing: [], cause: null };

const RECIPES_ONLY: Decision = {
  status: "deny",
  reason: "This organisation only runs recipes.",
  missing: [],
  cause: "rights",
};

export const NO_TARGET: Decision = {
  status: "deny",
  reason: "The target does not exist.",
  missing: [],
  cause: "target",
};

/** Places a refusal must not name, and what it says of them instead. */
interface Hidden {
  readonly places: ReadonlyArray<Place>;
  readonly says: string;
}

const NOTHING_HIDDEN: ReadonlyArray<Hidden> = [];

const hides = (hidden: Hidden, need: Need) =>
  need.kind === "level" &&
  Arr.some(hidden.places, (place) => scopeOf(place) === scopeOf(need.place));

/** Refuses for `unmet`, naming none of the hidden places: it says they exist, never which. */
const refusal = (
  reason: string,
  unmet: ReadonlyArray<Need>,
  hidden: ReadonlyArray<Hidden> = NOTHING_HIDDEN,
): Decision => {
  const shown = Arr.filter(unmet, (need) => !Arr.some(hidden, (place) => hides(place, need)));
  const says = Arr.filter(hidden, (place) => Arr.some(unmet, (need) => hides(place, need)));
  return {
    status: "deny",
    reason: [reason, ...Arr.map(says, (place) => place.says)].join(" "),
    missing: Arr.map(shown, missingOf),
    cause:
      unmet.length > 0 && Arr.every(unmet, (need) => need.kind === "level" && need.ceiling)
        ? "ceiling"
        : "rights",
  };
};

const unmetBy = (holder: Holder, needs: ReadonlyArray<Need>) =>
  Arr.filter(needs, (need) => !meets(holder, need));

const isLevel = (need: Need): need is LevelNeed => need.kind === "level";

/**
 * What a refusal names of `unmet`: the rights the call itself takes, and what it would hand out
 * beyond the caller's own only once those are held. Whoever has no business with the call learns
 * nothing of what its target holds.
 */
const named = (unmet: ReadonlyArray<Need>): ReadonlyArray<Need> => {
  const own = Arr.filter(unmet, (need) => !(need.kind === "level" && need.ceiling));
  return own.length > 0 ? own : unmet;
};

/** What granting `unmet` to a token would take, or nothing when a grant cannot bring all of it. */
const extensionOf = (
  unmet: ReadonlyArray<Need>,
): ReadonlyArray<Access.TokenLevelGrant> | undefined => {
  const levels = Arr.filter(unmet, isLevel);
  if (levels.length !== unmet.length) return undefined;
  return Arr.flatMap(levels, ({ category, level, place }) =>
    level === "none" ? [] : [{ category, level, scope: scopeOf(place) }],
  );
};

const decideToken = (
  subject: TokenSubject,
  needs: ReadonlyArray<Need>,
  hidden: ReadonlyArray<Hidden>,
): Decision => {
  const personal = Arr.filter(needs, (need) => need.kind === "person");
  if (personal.length > 0) return refusal("Sign in as a person to do this.", personal);
  const beyondOwner = unmetBy(subject.owner, needs);
  if (beyondOwner.length > 0) {
    return refusal("The token's owner lacks the rights for this.", named(beyondOwner), hidden);
  }
  const beyondOwn = unmetBy(subject.own, needs);
  if (beyondOwn.length === 0) return ALLOW;
  const refused = refusal(
    "The token lacks the rights for this. Its owner can add them.",
    beyondOwn,
    hidden,
  );
  // An extension names every place it grants on, so none is offered past a hidden one.
  return {
    ...refused,
    extend: refused.missing.length < beyondOwn.length ? undefined : extensionOf(beyondOwn),
  };
};

export type Reach = "covers" | "touches" | "none";

const reachOf = (holder: Holder, target: Place): Reach => {
  if (Arr.some(holder.grants, (grant) => covers(grant.place, target))) return "covers";
  return sees(holder, target) ? "touches" : "none";
};

const REACH_RANK: Readonly<Record<Reach, number>> = { none: 0, touches: 1, covers: 2 };

const lesser = (own: Reach, owner: Reach): Reach =>
  REACH_RANK[own] <= REACH_RANK[owner] ? own : owner;

/** Computes the effective reach of `subject` on `target` (for tokens, the minimum of token and owner reach). */
export const reach = (subject: Subject, target: Place): Reach =>
  subject.kind === "person"
    ? reachOf(subject.holder, target)
    : lesser(reachOf(subject.own, target), reachOf(subject.owner, target));

/**
 * Returns true if `subject` has no reach to the target, the place a membership moves from, or any
 * handed-out place.
 * Unseen places return `NO_TARGET` instead of `Forbidden` so callers cannot probe IDs outside their
 * reach. The node is no secret: a call on it is refused for what it lacks, never as missing.
 */
const unseen = (subject: Subject, facts: Facts) => {
  const places = [
    ...(facts.place === undefined ? [] : [facts.place]),
    ...(facts.alsoPlaces ?? []),
    ...(facts.origin === undefined ? [] : [facts.origin]),
    ...Arr.map(facts.handed ?? [], (grant) => grant.place),
  ];
  return Arr.some(places, (place) => hiddenFrom(subject, place));
};

const hiddenFrom = (subject: Subject, place: Place) =>
  place.kind !== "node" && reach(subject, place) === "none";

/**
 * Facts a call holds without naming them, which the caller may not see: the servers that mount a
 * volume, and what the person a password reset lets in as holds.
 */
const hiddenIn = (subject: Subject, facts: Facts): ReadonlyArray<Hidden> => [
  {
    places: Arr.filter(facts.mounters ?? [], (place) => hiddenFrom(subject, place)),
    says: "Another server uses this volume.",
  },
  {
    places: Arr.filter(
      Arr.map(facts.letIn ?? [], (grant) => grant.place),
      (place) => hiddenFrom(subject, place),
    ),
    says: "They hold access where you cannot see.",
  },
];

const decideOne = (subject: Subject, action: Action, facts: Facts): Decision => {
  const needs = needsOf(action, facts);
  if (needs === undefined || unseen(subject, facts)) return NO_TARGET;
  if (ACTION_RULES[action].custom === true && facts.recipesOnly === true) return RECIPES_ONLY;
  const hidden = hiddenIn(subject, facts);
  if (subject.kind === "token") return decideToken(subject, needs, hidden);
  const unmet = unmetBy(subject.holder, needs);
  return unmet.length === 0 ? ALLOW : refusal("Missing rights.", named(unmet), hidden);
};

export const decide = (subject: Subject, action: Action, facts: Facts): Decision => {
  if (facts.altPlace === undefined) {
    return decideOne(subject, action, facts);
  }
  const primary = decideOne(subject, action, { ...facts, altPlace: undefined });
  if (primary.status === "allow") return primary;
  const secondary = decideOne(subject, action, {
    ...facts,
    place: facts.altPlace,
    altPlace: undefined,
  });
  if (secondary.status === "allow") return secondary;
  return primary.cause === "target" ? secondary : primary;
};

const organisationsHeld = (holder: Holder): "all" | ReadonlySet<Ids.OrgId> => {
  const orgs = new Set<Ids.OrgId>();
  for (const { place } of holder.grants) {
    if (place.kind === "node") return "all";
    orgs.add(place.org);
  }
  return orgs;
};

/** The organisations `subject` is a member of: a token's within its owner's. */
export const organisationsSeen = (subject: Subject): "all" | ReadonlySet<Ids.OrgId> => {
  if (subject.kind === "person") return organisationsHeld(subject.holder);
  const own = organisationsHeld(subject.own);
  const owner = organisationsHeld(subject.owner);
  if (own === "all") return owner;
  if (owner === "all") return own;
  return new Set(Arr.filter(Arr.fromIterable(own), (org) => owner.has(org)));
};

/**
 * Organisations whose rights changes can alter what `subject` may do or is told: for a token, its
 * owner's too, since they decide what a refusal offers to extend.
 */
export const organisationsAffecting = (subject: Subject): "all" | ReadonlySet<Ids.OrgId> => {
  if (subject.kind === "person") return organisationsHeld(subject.holder);
  const own = organisationsHeld(subject.own);
  const owner = organisationsHeld(subject.owner);
  return own === "all" || owner === "all" ? "all" : new Set([...own, ...owner]);
};
