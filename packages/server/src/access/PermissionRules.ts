/**
 * Pure evaluator on permission sets: what each action takes, where, and whether a person or a
 * token holds it. The loader reads each role and token grant as the set it holds.
 */
import { type Access, type Ids, Permissions, PermissionScopes } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Result from "effect/Result";

import { covers, NODE, orgOf, type Place, projectOf, scopeOf } from "./ResolvedScopes.ts";

type Permission = Permissions.PermissionId;
type Action = Access.Action;

/** A role's permissions on a place, or the permissions a token was granted there. */
export type Grant = PermissionScopes.Grant<Place>;

/** What a person or a token holds. */
export interface Holder {
  readonly grants: ReadonlyArray<Grant>;
}

/** Whether `holder` is a member at `target`: a grant there, above or below it. */
export const sees = (holder: Holder, target: Place): boolean =>
  PermissionScopes.sees(holder.grants, target);

export const holds = (holder: Holder, permission: Permission, target: Place): boolean =>
  PermissionScopes.holds(holder.grants, permission, target);

export type Need =
  | {
      readonly kind: "permission";
      readonly permission: Permission;
      readonly place: Place;
      /** Set for what a grant the call hands out holds, rather than what the call itself takes. */
      readonly ceiling: boolean;
    }
  /**
   * `permission` on `place`, or on every server in `mounters`: what a call takes on a volume is
   * held on its project or on all the servers that use it, since changing it changes them all.
   */
  | {
      readonly kind: "volume";
      readonly permission: Permission;
      readonly place: Place;
      readonly mounters: Arr.NonEmptyReadonlyArray<Place>;
    }
  | { readonly kind: "membership"; readonly place: Place }
  | { readonly kind: "person" };

type PermissionNeed = Extract<Need, { readonly kind: "permission" }>;

const permissionOn = (permission: Permission, place: Place): PermissionNeed => ({
  kind: "permission",
  permission,
  place,
  ceiling: false,
});

const isHanded = (need: Need): boolean => need.kind === "permission" && need.ceiling;

const meets = (holder: Holder, need: Need): boolean => {
  switch (need.kind) {
    case "permission":
      return need.ceiling
        ? PermissionScopes.holdsThroughout(holder.grants, need.permission, need.place)
        : holds(holder, need.permission, need.place);
    case "volume":
      return (
        holds(holder, need.permission, need.place) ||
        Arr.every(need.mounters, (place) => holds(holder, need.permission, place))
      );
    case "membership":
      return sees(holder, need.place);
    case "person":
      return true;
  }
};

/**
 * A grant brings its floor with it, so handing one out takes the floor where it lands too. A
 * permission does nothing granted below its reach: a role on one server creates no project, and
 * one inside an organisation holds nothing of the node. Handing it out there gives nothing and so
 * takes nothing, whatever the set handed out names: whoever holds all a role does on one server
 * may give that role there.
 */
const ceilingNeeds = (handed: ReadonlyArray<Grant>): ReadonlyArray<Need> =>
  Arr.flatMap(handed, ({ permissions, place }) =>
    Arr.filterMap(
      [...Permissions.FLOOR, ...Permissions.sorted(permissions)],
      (permission): Result.Result<Need, void> =>
        PermissionScopes.reaches(permission, place.kind)
          ? Result.succeed({ kind: "permission", permission, place, ceiling: true })
          : Result.failVoid,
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

/**
 * Where a rule takes a permission. `volume` is the call's target, which for a volume is its
 * project, or else every server that mounts the volume when one does.
 */
type On = "target" | "project" | "org" | "origin" | "mounters" | "volume" | "node";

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
  "node.alerts.update": node("node.settings"),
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
  // Inside an organisation, taking a role back takes covering it, as handing it out does: nobody
  // removes, demotes or uninvites someone who holds more than they do (`Facts.taken`).
  "member.remove": { ...on("members.manage"), grants: true, ceiling: true },
  "invite.list": on("members.read"),
  "invite.create": { ...on("members.manage"), grants: true, ceiling: true },
  "invite.withdraw": { ...on("members.manage"), grants: true, ceiling: true },
  "invite.remove": { ...on("members.manage"), grants: true },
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
  // Checked beside `unit.update` when an edit changes the limits: they spend the budget.
  "unit.resize": onUnit("servers.resize"),
  "unit.delete": onUnit("servers.delete"),
  "unit.forward": onUnit("network.forward"),
  "volume.create": on("volumes.manage", "project"),
  // A volume's settings are its servers' as much as its project's: whoever reads all of them reads it.
  "volume.read": on("settings.read", "volume"),
  "volume.update": on("volumes.manage", "volume"),
  // A shorter retention has the scheduler prune backups, as surely as `backup.delete` does.
  "volume.setBackupPolicy": on("backups.manage", "volume"),
  // Only a volume no server mounts is deleted, and that one is its project's alone: deleting is a
  // power of the project, as creating is.
  "volume.delete": on("volumes.delete", "project"),
  // Only who runs the node knows which disk belongs there.
  "volume.acceptDirectory": node("node.settings"),
  "volume.restore": {
    needs: [
      ["backups.manage", "volume"],
      ["power.control", "mounters"],
    ],
  },
  // A backup is reached through its volume while that lives, and through its project after.
  "backup.list": on("files.read", "volume"),
  "backup.create": on("files.write", "volume"),
  "backup.delete": on("backups.manage", "volume"),
  "backup.download": on("files.read", "volume"),
  // The scheduler prunes every volume on the policy by it.
  "backupPolicy.update": on("org.manage", "org"),
  "backupPolicy.delete": on("org.manage", "org"),
  "build.list": on("settings.read"),
  "build.create": { ...on("servers.custom", "project"), custom: true },
  "build.cancel": on("servers.custom", "project"),
  "console.read": onUnit("console.read"),
  "console.write": onUnit("console.send"),
  // A command in the container runs what no recipe vetted. It is one permission, held whole by one
  // role or one token grant, so the role editor shows who can run one.
  "console.exec": { ...onUnit("console.exec"), custom: true },
  "power.read": onUnit("status.read"),
  "power.start": onUnit("power.control"),
  "power.stop": onUnit("power.control"),
  "power.restart": onUnit("power.control"),
  "power.update": onUnit("power.update"),
  "power.startNew": on("power.control", "project"),
  // Acknowledging or resolving an alert: whoever operates what it is filed on.
  "alert.update": on("power.control"),
  // An alert on someone's own account, such as about their tokens: theirs alone, as those are.
  "alert.updateOwn": PERSON,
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
  "secret.reveal": on("secrets.manage"),
  "secret.write": on("secrets.manage"),
  "network.read": on("status.read"),
  "network.write": on("network.manage"),
  // An integration holds a credential of the whole organisation's, whatever it is used for.
  "integration.write": on("org.manage", "org"),
  "gateway.reconcile": node("node.settings"),
  "access.read": on("members.read"),
  "person.list": node("members.read"),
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
  // The key opens every secret the node stores: only for a person who could already read them all.
  "masterKey.manage": {
    who: "person",
    needs: [
      ["node.settings", "node"],
      ["people.impersonate", "node"],
      ["secrets.manage", "node"],
    ],
  },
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
  /**
   * Grants the action hands out: checked against the actor's ceiling, on places the actor must see.
   * For an edit of a role or a token, only what it adds; none at all when it adds nothing, since a
   * grant of no permission still brings its floor.
   */
  readonly handed?: ReadonlyArray<Grant> | undefined;
  /**
   * Grants the action takes back: a membership removed or what one held before it changes, an
   * invite withdrawn, or what a role edit takes from those who hold the role. Checked against the
   * actor's ceiling as `handed` is: only who could give a role takes it away.
   */
  readonly taken?: ReadonlyArray<Grant> | undefined;
  /**
   * What the person the action lets in as holds: checked against the actor's ceiling. The call
   * never named these places, so not seeing them is no reason to call its target missing.
   */
  readonly letIn?: ReadonlyArray<Grant> | undefined;
  /** The target's organisation only runs recipes; resolved only for `custom` rules. */
  readonly recipesOnly?: boolean | undefined;
}

/** Returns true if deciding `action` needs `Facts.recipesOnly`. */
export const bindsRecipePolicy = (action: Action): boolean => ACTION_RULES[action].custom === true;

const placesOn = (where: On, facts: Facts): ReadonlyArray<Place> | undefined => {
  if (where === "node") return [NODE];
  if (where === "mounters") return facts.mounters ?? [];
  if (where === "origin") return facts.origin === undefined ? [] : [facts.origin];
  if (facts.place === undefined) return undefined;
  if (where === "target" || where === "volume") return [facts.place, ...(facts.alsoPlaces ?? [])];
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
  const mounters = facts.mounters ?? [];
  for (const [permission, where] of needs) {
    const places = placesOn(where, facts);
    if (places === undefined) return undefined;
    found.push(
      ...Arr.map(places, (place): Need => {
        if (where === "volume" && Arr.isReadonlyArrayNonEmpty(mounters)) {
          return { kind: "volume", permission, place, mounters };
        }
        return permissionOn(grants ? granting(permission, place) : permission, place);
      }),
    );
  }
  return found;
};

export const needsOf = (action: Action, facts: Facts): ReadonlyArray<Need> | undefined => {
  const rule = ACTION_RULES[action];
  const who = whoNeeds(rule.who, facts);
  const permissions = permissionNeeds(rule.needs ?? [], rule.grants === true, facts);
  const misplaced = rule.unitOnly === true && facts.place?.kind !== "unit";
  if (who === undefined || permissions === undefined || misplaced) return undefined;
  // On the node, `node.access` is trusted with all access to the node, and takes back even what
  // it may not hand out. Inside an organisation, taking a role back takes covering it.
  const taken = Arr.filter(facts.taken ?? [], (grant) => grant.place.kind !== "node");
  const within = [...(facts.handed ?? []), ...taken, ...(facts.letIn ?? [])];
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

/** A need as a refusal names it: one permission on one place, a membership, or being a person. */
type Spelled = Exclude<Need, { readonly kind: "volume" }>;

const missingOf = (need: Spelled): Access.MissingRight => {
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
const keyOf = (need: Spelled): string => {
  switch (need.kind) {
    case "permission":
      return `${need.permission}@${scopeOf(need.place)}`;
    case "membership":
      return `member@${scopeOf(need.place)}`;
    case "person":
      return "person";
  }
};

const once = (needs: ReadonlyArray<Spelled>): ReadonlyArray<Spelled> =>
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

interface Hidden {
  readonly places: ReadonlyArray<Place>;
  readonly says: string;
}

const NOTHING_HIDDEN: ReadonlyArray<Hidden> = [];

/** The one fact a refusal tells of a server the caller cannot see: that it uses the volume. */
const SHARED_VOLUME = "Another server uses this volume.";

/** The same fact, for a token whose owner cannot give what would lift it. */
const SHARED_VOLUME_FOR_TOKEN =
  "It would need every other server that uses this volume too, or the project.";

/** Whether `need` turns on a hidden place: a volume's does when a server that uses it is hidden. */
const hides = (hidden: Hidden, need: Need) => {
  const at = (place: Place) => Arr.some(hidden.places, (each) => scopeOf(each) === scopeOf(place));
  if (need.kind === "volume") return Arr.some(need.mounters, at);
  return need.kind === "permission" && at(need.place);
};

const hiddenBy = (hidden: ReadonlyArray<Hidden>, need: Need) =>
  Arr.some(hidden, (each) => hides(each, need));

/**
 * What a refusal asks of `holder` for each of `unmet`. A volume's permission is asked for on the
 * servers that use it and lack it, the least that would do, when the caller sees them all; on its
 * project otherwise, so that no server the caller cannot see is named or hinted at by omission.
 */
const askedOf = (
  unmet: ReadonlyArray<Need>,
  holder: Holder,
  hidden: ReadonlyArray<Hidden>,
): ReadonlyArray<Spelled> =>
  once(
    Arr.flatMap(unmet, (need): ReadonlyArray<Spelled> => {
      if (need.kind !== "volume") return [need];
      if (hiddenBy(hidden, need)) return [permissionOn(need.permission, need.place)];
      return Arr.filter(
        Arr.map(need.mounters, (place) => permissionOn(need.permission, place)),
        (each) => !meets(holder, each),
      );
    }),
  );

/** Refuses `holder` for `unmet`, naming none of the hidden places: it says they exist, never which. */
const refusal = (
  reason: string,
  unmet: ReadonlyArray<Need>,
  holder: Holder,
  hidden: ReadonlyArray<Hidden> = NOTHING_HIDDEN,
): Decision => {
  const shown = Arr.filter(askedOf(unmet, holder, hidden), (need) => !hiddenBy(hidden, need));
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

const isPermission = (need: Spelled): need is PermissionNeed => need.kind === "permission";

/**
 * What a refusal names of `unmet`: the permissions the call itself takes, and what it would hand
 * out beyond the caller's own only once those are held. Whoever has no business with the call
 * learns nothing of what its target holds.
 */
const named = (unmet: ReadonlyArray<Need>): ReadonlyArray<Need> => {
  const own = Arr.filter(unmet, (need) => !isHanded(need));
  return own.length > 0 ? own : unmet;
};

/**
 * What granting `asked` to a token would take, or nothing when a grant cannot bring all of it. An
 * extension names every place it grants on, so none is offered past a hidden one, nor where its
 * owner holds the volume's servers but not its project.
 */
const extensionOf = (
  asked: ReadonlyArray<Spelled>,
  owner: Holder,
  hidden: ReadonlyArray<Hidden>,
): ReadonlyArray<PermissionOn> | undefined => {
  const permissions = Arr.filter(asked, isPermission);
  const grantable = Arr.every(permissions, (need) => !hiddenBy(hidden, need) && meets(owner, need));
  if (permissions.length !== asked.length || !grantable) return undefined;
  return Arr.map(permissions, ({ permission, place }) => ({ permission, scope: scopeOf(place) }));
};

const decideToken = (
  subject: TokenSubject,
  needs: ReadonlyArray<Need>,
  hidden: ReadonlyArray<Hidden>,
): Decision => {
  const personal = Arr.filter(needs, (need) => need.kind === "person");
  if (personal.length > 0) {
    return refusal("Sign in as a person to do this.", personal, subject.own);
  }
  const beyondOwner = unmetBy(subject.owner, needs);
  if (beyondOwner.length > 0) {
    return refusal(
      "The token's owner lacks the rights for this.",
      named(beyondOwner),
      subject.owner,
      hidden,
    );
  }
  const beyondOwn = unmetBy(subject.own, needs);
  if (beyondOwn.length === 0) return ALLOW;
  const extend = extensionOf(askedOf(beyondOwn, subject.own, hidden), subject.owner, hidden);
  if (extend !== undefined) {
    const refused = refusal(
      "The token lacks the rights for this. Its owner can add them.",
      beyondOwn,
      subject.own,
      hidden,
    );
    return { ...refused, extend };
  }
  // No grant its owner can give lifts it: the token would need a server it cannot be named, or
  // the project its owner does not hold. Say so, and promise nothing.
  return refusal(
    "The token lacks the rights for this.",
    beyondOwn,
    subject.own,
    Arr.map(hidden, (each) =>
      each.says === SHARED_VOLUME ? { ...each, says: SHARED_VOLUME_FOR_TOKEN } : each,
    ),
  );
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
    says: SHARED_VOLUME,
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
  return unmet.length === 0
    ? ALLOW
    : refusal("Missing rights.", named(unmet), subject.holder, hidden);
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

/** What `holder` holds on all of `place`, as the panel reckons it too. */
export const heldOn = (holder: Holder, place: Place): ReadonlyArray<Permission> =>
  PermissionScopes.heldOn(holder.grants, place);

/** What `subject` holds on the node itself, and so everywhere: a token's within its owner's. */
export const nodePermissions = (subject: Subject): ReadonlyArray<Permission> =>
  subject.kind === "person"
    ? heldOn(subject.holder, NODE)
    : Arr.filter(heldOn(subject.own, NODE), (permission) => holds(subject.owner, permission, NODE));
