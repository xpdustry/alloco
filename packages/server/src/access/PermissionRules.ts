/**
 * Pure evaluator on permission sets: what each action takes, where, and whether a person or a
 * token holds it. Roles are still stored as levels: the loader turns each into its set once, with
 * `PermissionMatrix.permissionsOf`, before anything is asked here.
 */
import type { Access, Ids } from "@alloco/contract";
import { Permissions } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Result from "effect/Result";

import { covers, NODE, orgOf, type Place, projectOf, scopeOf, touches } from "./Places.ts";

type Permission = Permissions.PermissionId;
type Action = Access.Action;

/** A role's permissions on a place, or the permissions a token was granted there. */
export interface Grant {
  readonly place: Place;
  readonly permissions: ReadonlySet<Permission>;
}

/** What a person or a token holds. */
export interface Holder {
  readonly grants: ReadonlyArray<Grant>;
}

const FLOOR: ReadonlySet<Permission> = new Set(Permissions.FLOOR);

/** Whether `holder` is a member at `target`: a grant there, above or below it. */
export const sees = (holder: Holder, target: Place): boolean =>
  Arr.some(holder.grants, (grant) => touches(grant.place, target));

/**
 * Whether `holder` holds `permission` on all of `target`: through a grant on it or above it. A
 * floor permission comes with any such grant, and with seeing a place inside the node at all. The
 * node has no floor: whoever holds something inside it reads nothing of the node.
 */
export const holds = (holder: Holder, permission: Permission, target: Place): boolean => {
  if (!FLOOR.has(permission)) {
    return Arr.some(
      holder.grants,
      (grant) => covers(grant.place, target) && grant.permissions.has(permission),
    );
  }
  return (
    Arr.some(holder.grants, (grant) => covers(grant.place, target)) ||
    (target.kind !== "node" && sees(holder, target))
  );
};

export type Need =
  | {
      readonly kind: "permission";
      readonly permission: Permission;
      readonly place: Place;
      /** Set for what a grant the call hands out holds, rather than what the call itself takes. */
      readonly ceiling: boolean;
    }
  | { readonly kind: "membership"; readonly place: Place }
  | { readonly kind: "person" };

type PermissionNeed = Extract<Need, { readonly kind: "permission" }>;

const isHanded = (need: Need): boolean => need.kind === "permission" && need.ceiling;

const meets = (holder: Holder, need: Need): boolean => {
  switch (need.kind) {
    case "permission":
      return holds(holder, need.permission, need.place);
    case "membership":
      return sees(holder, need.place);
    case "person":
      return true;
  }
};

/**
 * A grant brings its floor with it, so handing one out takes the floor where it lands too. Inside
 * an organisation a permission of the node does nothing, so handing it out there takes nothing:
 * a role's levels still come to some, and no token is granted them there.
 */
const ceilingNeeds = (handed: ReadonlyArray<Grant>): ReadonlyArray<Need> =>
  Arr.flatMap(handed, ({ permissions, place }) =>
    Arr.filterMap(
      [...Permissions.FLOOR, ...Permissions.sorted(permissions)],
      (permission): Result.Result<Need, void> =>
        place.kind !== "node" && Permissions.NODE_ONLY.has(permission)
          ? Result.failVoid
          : Result.succeed({ kind: "permission", permission, place, ceiling: true }),
    ),
  );

export const coversRole = (
  holder: Holder,
  permissions: ReadonlySet<Permission>,
  place: Place,
): boolean => Arr.every(ceilingNeeds([{ place, permissions }]), (need) => meets(holder, need));

/**
 * The permission that hands out roles on `place`. On the node a role reaches every organisation
 * and the node itself, so it takes a permission of its own.
 */
const granting = (permission: Permission, place: Place): Permission =>
  place.kind === "node" ? "node.access" : permission;

export const canGrantRoleOnScope = (
  holder: Holder,
  permissions: ReadonlySet<Permission>,
  place: Place,
): boolean =>
  holds(holder, granting("members.manage", place), place) && coversRole(holder, permissions, place);

type On = "target" | "project" | "org" | "origin" | "mounters" | "node";

interface Rule {
  readonly who?: "person" | "member";
  readonly needs?: ReadonlyArray<readonly [Permission, On]>;
  /** Enforces the grant ceiling: everything handed out must be held by the actor where it lands. */
  readonly ceiling?: true;
  /** Hands out or takes roles: on the node its needs become `node.access`. */
  readonly grants?: true;
  /** Restricts the action to unit targets; non-unit targets evaluate as `NO_TARGET`. */
  readonly unitOnly?: true;
  /** Runs a workload that is not a recipe: an organisation that only runs recipes refuses it to everyone. */
  readonly custom?: true;
  /** Extra needs when the target server runs no recipe (`Facts.customUnit`). */
  readonly customUnitNeeds?: ReadonlyArray<readonly [Permission, On]>;
}

/**
 * A person's own account: its sessions, its tokens and the invites it takes. A token never acts
 * here, whatever it holds, so none can mint another or widen itself.
 */
const PERSON: Rule = { who: "person" };
const on = (permission: Permission, where: On = "target"): Rule => ({
  needs: [[permission, where]],
});
const onUnit = (permission: Permission, where: On = "target"): Rule => ({
  ...on(permission, where),
  unitOnly: true,
});
/** The node's own: its health, settings, updates, organisations, recipes and accounts. */
const node = (permission: Permission): Rule => on(permission, "node");

const ACTION_RULES: { readonly [A in Action]: Rule } = {
  "node.settings.update": node("node.settings"),
  "node.health.read": node("node.read"),
  "node.operations.read": node("node.read"),
  "node.alerts.update": node("node.operate"),
  "recipe.write": node("node.recipes"),
  "org.create": node("node.orgs"),
  "org.read": { who: "member" },
  "org.update": on("org.manage", "org"),
  "org.delete": node("node.orgs.delete"),
  "org.setBudget": node("node.orgs"),
  "org.addPortRange": node("node.orgs"),
  "org.releasePortRange": node("node.orgs"),
  "org.setPortRanges": node("node.orgs"),
  "org.setRecipePolicy": node("node.orgs"),
  "org.setDomainVerification": node("node.settings"),
  "role.list": on("members.read", "org"),
  "role.create": { ...on("roles.manage", "org"), grants: true },
  "role.update": { ...on("roles.manage", "org"), grants: true, ceiling: true },
  "role.delete": { ...on("roles.manage", "org"), grants: true },
  "member.list": on("members.read"),
  "member.grant": { ...on("members.manage"), grants: true, ceiling: true },
  "member.update": {
    needs: [
      ["members.manage", "target"],
      ["members.manage", "origin"],
    ],
    grants: true,
    ceiling: true,
  },
  "member.remove": { ...on("members.manage"), grants: true },
  "invite.list": on("members.read"),
  "invite.create": { ...on("members.manage"), grants: true, ceiling: true },
  "invite.withdraw": { ...on("members.manage"), grants: true },
  "invite.accept": PERSON,
  "session.revoke": PERSON,
  "pin.update": PERSON,
  "token.list": PERSON,
  "token.mint": { ...PERSON, ceiling: true },
  "token.update": { ...PERSON, ceiling: true },
  "token.revoke": PERSON,
  "share.list": { who: "member" },
  "share.create": on("shares.manage"),
  "share.revoke": on("shares.manage"),
  "project.create": on("projects.manage", "org"),
  "project.update": on("settings.write"),
  "project.delete": on("projects.manage", "org"),
  // A recipe server needs only `servers.create`; anything else also checks `unit.custom`.
  "unit.create": on("servers.create", "project"),
  "unit.custom": { ...on("servers.custom", "project"), custom: true },
  "unit.update": onUnit("settings.write"),
  "unit.delete": {
    ...onUnit("servers.delete", "project"),
    customUnitNeeds: [["servers.custom", "project"]],
  },
  "unit.forward": onUnit("network.forward"),
  "volume.create": on("volumes.manage", "project"),
  "volume.update": on("volumes.manage", "project"),
  // A shorter retention has the scheduler prune backups, as surely as `backup.delete` does.
  "volume.setBackupPolicy": on("backups.manage", "project"),
  "volume.delete": on("volumes.delete", "project"),
  "volume.restore": {
    needs: [
      ["backups.manage", "project"],
      ["power.control", "mounters"],
    ],
  },
  "backup.list": on("files.read"),
  "backup.create": on("files.write"),
  "backup.delete": on("backups.manage"),
  "backup.download": on("files.write"),
  // The scheduler prunes every volume on the policy by it.
  "backupPolicy.update": on("org.manage", "org"),
  "backupPolicy.delete": on("org.manage", "org"),
  "build.list": on("settings.read"),
  "build.create": { ...on("servers.custom", "project"), custom: true },
  "build.cancel": on("servers.custom", "project"),
  "console.read": onUnit("console.read"),
  "console.write": onUnit("console.send"),
  // A command in the container reads its environment's secrets and writes its volumes, and runs
  // what no recipe vetted.
  "console.exec": {
    unitOnly: true,
    custom: true,
    needs: [
      ["console.send", "target"],
      ["files.write", "target"],
      ["settings.write", "target"],
    ],
  },
  "power.read": onUnit("power.read"),
  "power.start": onUnit("power.control"),
  "power.stop": onUnit("power.control"),
  "power.restart": onUnit("power.control"),
  "power.redeploy": onUnit("power.update"),
  "power.update": onUnit("power.update"),
  "power.startNew": on("power.control", "project"),
  // Acknowledging or resolving an alert: whoever operates what it is filed on.
  "alert.update": on("power.control"),
  "files.read": onUnit("files.read"),
  "files.write": onUnit("files.write"),
  "files.remove": onUnit("files.write"),
  "files.saveAndRestart": {
    unitOnly: true,
    needs: [
      ["files.write", "target"],
      ["power.control", "target"],
    ],
  },
  "config.read": on("settings.read"),
  "config.write": on("settings.write"),
  // Whoever may write a secret may read it back, a token included.
  "secret.reveal": on("settings.write"),
  "network.read": on("network.read"),
  "network.write": on("network.manage"),
  "gateway.reconcile": node("node.operate"),
  "access.read": on("members.read"),
  "person.list": node("people.read"),
  "person.create": node("people.manage"),
  "person.update": node("people.manage"),
  // A new password is a way in as that person: it takes covering all they hold, and being a person.
  // A token may make new people, never become one who exists already.
  "person.resetPassword": { ...node("people.impersonate"), ...PERSON, ceiling: true },
  // Seeing the node as them shows all they can see, so it takes what a way in as them does.
  "person.view": { ...node("people.impersonate"), ...PERSON, ceiling: true },
  "person.revokeSessions": node("people.manage"),
  "system.read": node("node.read"),
  "system.update": node("node.settings"),
  "system.builds.read": node("node.read"),
  "system.builds.update": node("node.recipes"),
  "systemBackup.create": node("node.settings"),
  "systemBackup.delete": node("node.settings"),
};

/** What a call is about. */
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

const permissionNeeds = (
  needs: NonNullable<Rule["needs"]>,
  grants: boolean,
  facts: Facts,
): ReadonlyArray<Need> | undefined => {
  const found: Array<Need> = [];
  for (const [permission, where] of needs) {
    const places = placesOn(where, facts);
    if (places === undefined) return undefined;
    found.push(
      ...Arr.map(places, (place): Need => ({
        kind: "permission",
        permission: grants ? granting(permission, place) : permission,
        place,
        ceiling: false,
      })),
    );
  }
  return found;
};

export const needsOf = (action: Action, facts: Facts): ReadonlyArray<Need> | undefined => {
  const rule = ACTION_RULES[action];
  const who = whoNeeds(rule.who, facts);
  const permissions = permissionNeeds(
    [...(rule.needs ?? []), ...(facts.customUnit === true ? (rule.customUnitNeeds ?? []) : [])],
    rule.grants === true,
    facts,
  );
  const misplaced = rule.unitOnly === true && facts.place?.kind !== "unit";
  if (who === undefined || permissions === undefined || misplaced) return undefined;
  const within = [...(facts.handed ?? []), ...(facts.letIn ?? [])];
  return [...who, ...permissions, ...(rule.ceiling === true ? ceilingNeeds(within) : [])];
};

type TokenSubject = {
  readonly kind: "token";
  readonly own: Holder;
  readonly owner: Holder;
};

/** A token is allowed only what both it and its owner hold, as its owner's rights stand now. */
export type Subject = { readonly kind: "person"; readonly holder: Holder } | TokenSubject;

/** One permission on one place: what a token is granted beside its roles, and asks for. */
export type PermissionOn = Access.TokenPermissionGrant;

export interface Decision {
  readonly status: "allow" | "deny";
  readonly reason: string | null;
  /** Each lacked permission once on its place, in the order the call first takes it. */
  readonly missing: ReadonlyArray<Access.MissingRight>;
  /** Denial reason: `target` (missing/unseen), `ceiling` (grant ceiling exceeded), or `rights` (missing permission). */
  readonly cause: "target" | "ceiling" | "rights" | null;
  /**
   * Set on a token denied what its owner may do: the permissions that, granted to the token, would
   * let the call through.
   */
  readonly extend?: ReadonlyArray<PermissionOn> | undefined;
}

const missingOf = (need: Need): Access.MissingRight => {
  switch (need.kind) {
    case "permission":
      return { kind: "permission", permission: need.permission, scope: scopeOf(need.place) };
    case "membership":
      return { kind: "membership", scope: scopeOf(need.place) };
    case "person":
      return { kind: "person" };
  }
};

/** What a need asks, wherever in the call it comes from: two alike are named once. */
const keyOf = (need: Need): string => {
  switch (need.kind) {
    case "permission":
      return `${need.permission}@${scopeOf(need.place)}`;
    case "membership":
      return `member@${scopeOf(need.place)}`;
    case "person":
      return "person";
  }
};

const once = (needs: ReadonlyArray<Need>): ReadonlyArray<Need> =>
  Arr.dedupeWith(needs, (left, right) => keyOf(left) === keyOf(right));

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
  need.kind === "permission" &&
  Arr.some(hidden.places, (place) => scopeOf(place) === scopeOf(need.place));

/** Refuses for `unmet`, naming none of the hidden places: it says they exist, never which. */
const refusal = (
  reason: string,
  unmet: ReadonlyArray<Need>,
  hidden: ReadonlyArray<Hidden> = NOTHING_HIDDEN,
): Decision => {
  const shown = Arr.filter(once(unmet), (need) => !Arr.some(hidden, (place) => hides(place, need)));
  const says = Arr.filter(hidden, (place) => Arr.some(unmet, (need) => hides(place, need)));
  return {
    status: "deny",
    reason: [reason, ...Arr.map(says, (place) => place.says)].join(" "),
    missing: Arr.map(shown, missingOf),
    cause: unmet.length > 0 && Arr.every(unmet, isHanded) ? "ceiling" : "rights",
  };
};

const unmetBy = (holder: Holder, needs: ReadonlyArray<Need>) =>
  Arr.filter(needs, (need) => !meets(holder, need));

const isPermission = (need: Need): need is PermissionNeed => need.kind === "permission";

/**
 * What a refusal names of `unmet`: the permissions the call itself takes, and what it would hand
 * out beyond the caller's own only once those are held. Whoever has no business with the call
 * learns nothing of what its target holds.
 */
const named = (unmet: ReadonlyArray<Need>): ReadonlyArray<Need> => {
  const own = Arr.filter(unmet, (need) => !isHanded(need));
  return own.length > 0 ? own : unmet;
};

/** What granting `unmet` to a token would take, or nothing when a grant cannot bring all of it. */
const extensionOf = (unmet: ReadonlyArray<Need>): ReadonlyArray<PermissionOn> | undefined => {
  const permissions = Arr.filter(once(unmet), isPermission);
  if (permissions.length !== once(unmet).length) return undefined;
  return Arr.map(permissions, ({ permission, place }) => ({ permission, scope: scopeOf(place) }));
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
    extend: refused.missing.length < once(beyondOwn).length ? undefined : extensionOf(beyondOwn),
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

const hiddenFrom = (subject: Subject, place: Place) =>
  place.kind !== "node" && reach(subject, place) === "none";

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

/** What `holder` holds on all of `place`, in catalog order, the floor included where it comes. */
export const heldOn = (holder: Holder, place: Place): ReadonlyArray<Permission> =>
  Arr.filter(Permissions.PERMISSION_IDS, (permission) => holds(holder, permission, place));

/** What `subject` holds on the node itself, and so everywhere: a token's within its owner's. */
export const nodePermissions = (subject: Subject): ReadonlyArray<Permission> =>
  subject.kind === "person"
    ? heldOn(subject.holder, NODE)
    : Arr.filter(heldOn(subject.own, NODE), (permission) => holds(subject.owner, permission, NODE));
