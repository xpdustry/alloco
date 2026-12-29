/** What each action takes and where, and whether a person or a token holds it. No I/O. */
import { Access, Actions, type Ids, Permissions, PermissionScopes } from "@alloco/contract";
import * as Arr from "effect/Array";

type Permission = Permissions.PermissionId;

type TenantPlace =
  | { readonly kind: "org"; readonly org: Ids.OrgId }
  | { readonly kind: "project"; readonly org: Ids.OrgId; readonly project: Ids.ProjectId }
  | {
      readonly kind: "unit";
      readonly org: Ids.OrgId;
      readonly project: Ids.ProjectId;
      readonly unit: Ids.UnitId;
    };

export type Place = { readonly kind: "node" } | TenantPlace;

export const NODE: Place = { kind: "node" };

export const scopeOf = (place: Place): Access.Scope => {
  if (place.kind === "node") return Access.NODE_SCOPE;
  if (place.kind === "org") return Access.orgScope(place.org);
  return place.kind === "project"
    ? Access.projectScope(place.project)
    : Access.unitScope(place.unit);
};

/** What is held on a place: a role's permissions, or those a token was granted there. */
export type Grant = PermissionScopes.Grant<Place>;
export type Holder = ReadonlyArray<Grant>;

/** A token is allowed only what both it and its owner hold. A person owns themselves. */
export interface Subject {
  readonly kind: "person" | "token";
  readonly own: Holder;
  readonly owner: Holder;
}

export const holds: (holder: Holder, permission: Permission, target: Place) => boolean =
  PermissionScopes.holds;

export const touches: (one: Place, other: Place) => boolean = PermissionScopes.touches;

type NoTargets = Readonly<Record<PropertyKey, never>>;
type Org = { readonly org: Ids.OrgId };
export type RoleHome = Org | { readonly scope: typeof Access.NODE_SCOPE };

/** Where a call lands, as its targets name it. */
interface TargetsAt extends Record<Actions.Rule["at"], object> {
  readonly none: NoTargets;
  readonly org: Org;
  readonly home: RoleHome;
  readonly project: { readonly project: Ids.ProjectId };
  readonly unit: { readonly unit: Ids.UnitId };
  readonly volume: { readonly volume: Ids.VolumeId };
  readonly tenant: { readonly scope: Access.TenantScope };
  readonly scope: { readonly scope: Access.Scope };
}

type Role = { readonly role: Ids.RoleId };
type Row<P extends Ids.Prefix> = { readonly resource: Ids.Id<P> };

/** Actions whose targets say more than a place and a row, or less. */
interface ExtraTargets {
  readonly "role.update": RoleHome &
    Role & { readonly permissions: ReadonlyArray<Access.Permission> };
  readonly "role.delete": RoleHome & Role;
  readonly "member.grant": TargetsAt["scope"] & Role & Row<"per">;
  readonly "member.update": Row<"mem"> & Partial<TargetsAt["scope"] & Role>;
  readonly "member.remove": Row<"mem">;
  readonly "invite.create": TargetsAt["scope"] & Role;
  readonly "invite.withdraw": Row<"inv">;
  readonly "token.mint": { readonly grants: ReadonlyArray<Access.TokenGrant> };
  readonly "token.update": Row<"tok"> & { readonly grants?: ReadonlyArray<Access.TokenGrant> };
  readonly "share.revoke": Row<"shr">;
  readonly "backup.list":
    | (TargetsAt["tenant"] & Partial<Row<"bak">>)
    | TargetsAt["volume"]
    | Row<"bak">;
  readonly "backup.delete": TargetsAt["tenant"] & Row<"bak">;
  readonly "backup.download": TargetsAt["tenant"] & Row<"bak">;
}

type RowOf<R> = R extends { readonly resource: infer P extends Ids.Prefix } ? Row<P> : unknown;

type RuleTargets<R extends Actions.Rule> = R extends {
  readonly at: "none";
  readonly resource: Ids.Prefix;
}
  ? RowOf<R>
  : TargetsAt[R["at"]] & RowOf<R>;

export type ActionTargets = {
  readonly [A in Access.Action]: A extends keyof ExtraTargets
    ? ExtraTargets[A]
    : RuleTargets<(typeof Actions.ACTIONS)[A]>;
};

/** What a call is about. */
export interface Facts {
  readonly place?: Place | undefined;
  /** Further targets of the same call: each needs what `place` does. */
  readonly also?: ReadonlyArray<Place>;
  /** Allows the call alone, in place of `place`: the organisation that receives a share. */
  readonly alt?: Place | undefined;
  readonly mounters?: ReadonlyArray<Place>;
  /** What the call hands out. For an edit of a role or a token, only what it adds. */
  readonly handed?: Holder;
  /** What the call takes back: only who could give a role takes it away. */
  readonly taken?: Holder;
  /** All that the person the call lets in as holds. */
  readonly letIn?: Holder;
  /** The target's organisation only runs recipes. */
  readonly recipesOnly?: boolean;
}

export interface Need {
  readonly permission: Permission;
  readonly place: Place;
  /** Holding it on all of these is enough too: changing a volume changes the servers using it. */
  readonly mounters: ReadonlyArray<Place>;
  /** Asked for what the call hands out or takes back, not for the call itself. */
  readonly ceiling: boolean;
  /** Said in place of the name of a place the caller cannot see. */
  readonly concealed?: string;
}

const SHARED_VOLUME = "Another server uses this volume.";
const HELD_ELSEWHERE = "They hold access where you cannot see.";

const need = (permission: Permission, place: Place, more: Partial<Need> = {}): Need => ({
  permission,
  place,
  mounters: [],
  ceiling: false,
  ...more,
});

/** `place`, or the place of `kind` around it; none when `place` is itself around that. */
const outTo = (place: Place, kind: Permissions.Reach): Place | undefined => {
  if (kind === "node" || place.kind === "node") return NODE;
  if (kind === "unit") return place;
  if (kind === "org") return { kind, org: place.org };
  return place.kind === "org" ? undefined : { kind, org: place.org, project: place.project };
};

const LANDS_ON: Readonly<Record<keyof TargetsAt, ReadonlyArray<Place["kind"]>>> = {
  none: ["node"],
  org: ["org"],
  home: ["node", "org"],
  project: ["project"],
  unit: ["unit"],
  volume: ["project", "unit"],
  tenant: ["org", "project", "unit"],
  scope: ["node", "org", "project", "unit"],
};

/** Handing out or taking back a role on the node reaches everything, so it takes its own permission. */
const ownPermission = (permission: Permission, place: Place): Permission =>
  place.kind === "node" && (permission === "members.manage" || permission === "roles.manage")
    ? "node.access"
    : permission;

/**
 * A grant brings its floor with it, so handing one out takes the floor there too. A permission
 * granted below its reach gives nothing, so it takes nothing.
 */
const ceilingOf = (grants: Holder, concealed?: string): ReadonlyArray<Need> =>
  Arr.flatMap(grants, ({ permissions, place }) =>
    [...Permissions.FLOOR, ...Permissions.sorted(permissions)]
      .filter((permission) => PermissionScopes.reaches(permission, place.kind))
      .map((permission) =>
        need(permission, place, {
          ceiling: true,
          ...(concealed === undefined ? {} : { concealed }),
        }),
      ),
  );

/** What `rule` takes for a call on `place`, or nothing when it cannot land there. */
const needsOn = (rule: Actions.Rule, place: Place | undefined, mounters: ReadonlyArray<Place>) => {
  if (place === undefined || !LANDS_ON[rule.at].includes(place.kind)) return undefined;
  const needs: Array<Need> = [];
  for (const permission of rule.takes ?? []) {
    const { reach } = Permissions.permissionOf(permission);
    const on = outTo(place, reach);
    if (on === undefined) return undefined;
    const shared = rule.at === "volume" && reach === "unit" ? mounters : [];
    needs.push(
      need(ownPermission(permission, on), on, { mounters: shared, concealed: SHARED_VOLUME }),
    );
  }
  return needs;
};

/** All that `action` takes, or nothing when its target is not one it can land on. */
export const needsOf = (action: Access.Action, facts: Facts): ReadonlyArray<Need> | undefined => {
  const rule = Actions.ruleOf(action);
  const { also = [], handed = [], letIn = [], mounters = [], place, taken = [] } = facts;
  const targets = rule.at === "none" ? [NODE] : [place, ...also];
  const needs = targets.map((target) => needsOn(rule, target, mounters));
  if (!needs.every((each) => each !== undefined)) return undefined;
  const onMounters = (rule.takesOnMounters ?? []).flatMap((permission) =>
    mounters.map((mounter) => need(permission, mounter, { concealed: SHARED_VOLUME })),
  );
  // On the node, `node.access` takes back even what it may not hand out.
  const takenBack = taken.filter((grant) => grant.place.kind !== "node");
  const ceiling =
    rule.ceiling === undefined
      ? []
      : [...ceilingOf([...handed, ...takenBack]), ...ceilingOf(letIn, HELD_ELSEWHERE)];
  return [...needs.flat(), ...onMounters, ...ceiling];
};

const meets = (holder: Holder, { ceiling, mounters, permission, place }: Need) =>
  ceiling
    ? PermissionScopes.holdsThroughout(holder, permission, place)
    : holds(holder, permission, place) ||
      (mounters.length > 0 && mounters.every((mounter) => holds(holder, permission, mounter)));

/** Whether `holder` may give a role of `permissions` on `place`. */
export const canGrantRole = (
  holder: Holder,
  permissions: ReadonlySet<Permission>,
  place: Place,
): boolean =>
  holds(holder, ownPermission("members.manage", place), place) &&
  ceilingOf([{ place, permissions }]).every((each) => meets(holder, each));

export type Reach = "covers" | "touches" | "none";

const reachOf = (holder: Holder, target: Place): Reach => {
  if (holder.some((grant) => PermissionScopes.covers(grant.place, target))) return "covers";
  return PermissionScopes.sees(holder, target) ? "touches" : "none";
};

const FURTHEST: ReadonlyArray<Reach> = ["none", "touches", "covers"];

/** How far `subject` reaches `target`: for a token, the lesser of it and its owner. */
export const reach = ({ own, owner }: Subject, target: Place): Reach => {
  const reaches = [reachOf(own, target), reachOf(owner, target)];
  return FURTHEST.find((each) => reaches.includes(each)) ?? "none";
};

export interface Decision {
  readonly status: "allow" | "deny";
  readonly reason: string | null;
  readonly missing: ReadonlyArray<Access.MissingRight>;
  /** `target`: missing or unseen. `ceiling`: hands out more than the caller holds. */
  readonly cause: "target" | "ceiling" | "rights" | null;
  /** The permissions that, granted to the token, would let the call through. */
  readonly extend?: ReadonlyArray<Access.TokenPermissionGrant>;
}

const ALLOW: Decision = { status: "allow", reason: null, missing: [], cause: null };

const deny = (
  reason: string,
  cause: Decision["cause"],
  missing: Decision["missing"] = [],
): Decision => ({ status: "deny", reason, missing, cause });

export const NO_TARGET = deny("The target does not exist.", "target");

/** The node is no secret: a call on it is refused for what it lacks, never as missing. */
const hiddenFrom = (subject: Subject, place: Place) =>
  place.kind !== "node" && reach(subject, place) === "none";

const isHidden = (subject: Subject, { mounters, place }: Need) =>
  [place, ...mounters].some((each) => hiddenFrom(subject, each));

/**
 * What to ask `holder` for in place of `unmet`. For a volume that is the servers using it that lack
 * the permission, or its project when the caller cannot see them all: naming fewer would tell.
 */
const askedFor = (subject: Subject, holder: Holder, unmet: ReadonlyArray<Need>) =>
  unmet.flatMap((each) => {
    if (each.mounters.length === 0) return [each];
    if (isHidden(subject, each)) return [{ ...each, mounters: [] }];
    return each.mounters
      .map((place) => ({ ...each, place, mounters: [] }))
      .filter((on) => !meets(holder, on));
  });

const missingOf = ({ permission, place }: Need): Access.MissingRight => ({
  kind: "permission",
  permission,
  scope: scopeOf(place),
});

const refusal = (
  subject: Subject,
  holder: Holder,
  reason: string,
  unmet: ReadonlyArray<Need>,
): Decision => {
  const shown = askedFor(subject, holder, unmet).filter((each) => !isHidden(subject, each));
  const concealed = unmet
    .filter((each) => isHidden(subject, each))
    .flatMap((each) => each.concealed ?? []);
  return deny(
    Arr.dedupe([reason, ...concealed]).join(" "),
    unmet.every((each) => each.ceiling) ? "ceiling" : "rights",
    Arr.dedupe(shown.map(missingOf)),
  );
};

const decideAt = (subject: Subject, action: Access.Action, facts: Facts): Decision => {
  const rule = Actions.ruleOf(action);
  const needs = needsOf(action, facts);
  const named = [facts.place, ...(facts.also ?? []), ...(facts.handed ?? []).map((g) => g.place)];
  // An unseen place answers as a missing one, so nobody can probe for IDs beyond their reach.
  const unseen = named.some((place) => place !== undefined && hiddenFrom(subject, place));
  if (needs === undefined || unseen) return NO_TARGET;
  if (rule.custom === true && facts.recipesOnly === true) {
    return deny("This organisation only runs recipes.", "rights");
  }
  const isToken = subject.kind === "token";
  if (isToken && rule.person === true) {
    return deny("Sign in as a person to do this.", "rights", [{ kind: "person" }]);
  }
  const beyondOwner = needs.filter((each) => !meets(subject.owner, each));
  if (beyondOwner.length > 0) {
    // Whoever has no business with the call learns nothing of what its target holds.
    const itself = beyondOwner.filter((each) => !each.ceiling);
    return refusal(
      subject,
      subject.owner,
      isToken ? "The token's owner lacks the rights for this." : "Missing rights.",
      itself.length > 0 ? itself : beyondOwner,
    );
  }
  const beyondOwn = needs.filter((each) => !meets(subject.own, each));
  if (beyondOwn.length === 0) return ALLOW;
  const asked = askedFor(subject, subject.own, beyondOwn);
  const canExtend = asked.every((each) => !isHidden(subject, each) && meets(subject.owner, each));
  const lacks = "The token lacks the rights for this.";
  if (!canExtend) return refusal(subject, subject.own, lacks, beyondOwn);
  const extend = asked.map(({ permission, place }) => ({ permission, scope: scopeOf(place) }));
  return {
    ...refusal(subject, subject.own, `${lacks} Its owner can add them.`, beyondOwn),
    extend: Arr.dedupe(extend),
  };
};

export const decide = (subject: Subject, action: Access.Action, facts: Facts): Decision => {
  const decision = decideAt(subject, action, facts);
  if (facts.alt === undefined || decision.status === "allow") return decision;
  const instead = decideAt(subject, action, { ...facts, place: facts.alt });
  return instead.status === "allow" || decision.cause === "target" ? instead : decision;
};

type Organisations = "all" | ReadonlySet<Ids.OrgId>;

const organisationsOf = (holder: Holder): Organisations => {
  const orgs = holder.flatMap(({ place }) => (place.kind === "node" ? [] : [place.org]));
  return orgs.length < holder.length ? "all" : new Set(orgs);
};

/** The organisations `subject` is a member of: a token's within its owner's. */
export const organisationsSeen = (subject: Subject): Organisations => {
  const [own, owner] = [organisationsOf(subject.own), organisationsOf(subject.owner)];
  if (own === "all") return owner;
  return owner === "all" ? own : own.intersection(owner);
};

/** Those whose changes can alter what `subject` may do or is told: a token's owner's too. */
export const organisationsAffecting = (subject: Subject): Organisations => {
  const [own, owner] = [organisationsOf(subject.own), organisationsOf(subject.owner)];
  return own === "all" || owner === "all" ? "all" : own.union(owner);
};

/** What `subject` holds on the node itself, and so everywhere. */
export const nodePermissions = ({ own, owner }: Subject): ReadonlyArray<Permission> =>
  PermissionScopes.heldOn(own, NODE).filter((permission) => holds(owner, permission, NODE));
