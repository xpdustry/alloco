import { BuiltInRoles, Permissions, Places } from "@alloco/contract/pure";

import { brought, isFloor, settled } from "../org/outline.ts";
import { isPermissionGrant, type Place, type TokenGrant } from "./grants.ts";

type Permission = Permissions.PermissionId;

const NOTHING: ReadonlySet<Permission> = new Set();

/** What a token holds on one place, as the form keeps it: the role it follows and the permissions beside. */
export interface ScopeDraft {
  readonly scope: string;
  /** The role the scope follows, by ID; `null` once its permissions are set by hand. */
  readonly role: string | null;
  /** The permissions granted beside the role, or alone without one, as the token stores them. */
  readonly beside: ReadonlySet<Permission>;
  /** What of it came along with a tick, unchosen: unticking what brought it takes it away too. */
  readonly along: ReadonlySet<Permission>;
  /** The floor permission the place was held by alone, before anything else brought it. */
  readonly sees: Permission | null;
}

/** What a role gives on a scope now; `undefined` for one this person cannot list. */
export type PermissionsOfRole = (
  scope: string,
  role: string,
) => ReadonlySet<Permission> | undefined;

/** A draft as the form shows it, its role read from the live directory. */
export interface ShownScope extends ScopeDraft {
  /** What the role gives here now; `undefined` while it cannot be listed. */
  readonly rolePermissions: ReadonlySet<Permission> | undefined;
  /**
   * What the token can do here: the role's permissions and those beside, each with all it
   * includes. A floor permission only when it is all the token holds here: it sees the place.
   */
  readonly permissions: ReadonlySet<Permission>;
  /** The permissions held beside the role and not through it, in catalog order. */
  readonly extras: ReadonlyArray<Permission>;
}

/** Of `held`, what does anything on `scope`: below its reach a permission does nothing, and is dropped. */
const placed = (scope: string, held: Iterable<Permission>): ReadonlySet<Permission> => {
  const kind = Places.kindOfScope(scope);
  return new Set([...held].filter((id) => Places.reaches(id, kind)));
};

const draftOf = (
  scope: string,
  role: string | null,
  beside: Iterable<Permission>,
  along: ReadonlySet<Permission> = NOTHING,
  sees: Permission | null = null,
): ScopeDraft => ({ scope, role, beside: placed(scope, beside), along, sees });

/** `draft` as the form shows it now: a role's permissions are read live, never kept from when it opened. */
export const shownOf = (draft: ScopeDraft, permissionsOfRole: PermissionsOfRole): ShownScope => {
  const found = draft.role === null ? undefined : permissionsOfRole(draft.scope, draft.role);
  const rolePermissions = found === undefined ? undefined : placed(draft.scope, found);
  const permissions = placed(
    draft.scope,
    settled([...(rolePermissions ?? []), ...draft.beside], draft.role !== null),
  );
  const extras =
    draft.role === null
      ? []
      : Permissions.sorted(
          [...Permissions.closed(draft.beside)].filter((id) => !rolePermissions?.has(id)),
        );
  // What the role gives now is the role's, whatever brought it before.
  const along = new Set(
    [...draft.along].filter((id) => permissions.has(id) && !rolePermissions?.has(id)),
  );
  return { ...draft, along, rolePermissions, permissions, extras };
};

/** A scope that holds nothing yet. */
export const emptyDraft = (scope: string): ScopeDraft => draftOf(scope, null, NOTHING);

/**
 * What `shown`, set by hand, holds as `next`: a place the token saw by its floor alone is seen
 * still once whatever was ticked there since is taken away again.
 */
const byHand = (
  shown: ShownScope,
  next: ReadonlySet<Permission>,
  along: ReadonlySet<Permission>,
): ScopeDraft => {
  const alone = [...shown.permissions].find(isFloor);
  const sees = alone ?? shown.sees;
  const back = next.size === 0 && alone === undefined && sees !== null ? [sees] : next;
  return draftOf(shown.scope, null, back, along, next.size === 0 ? null : sees);
};

/**
 * `shown` holding `next`, of which `along` came with a tick unchosen. Adding keeps the role and
 * holds what it lacks beside it; taking away
 * what the role gives sets the whole scope by hand, so the role no longer reaches it. A role that
 * cannot be listed stays: what is set there is held beside it. A permission granted beside the
 * role stays while it is ticked, even one the role gives too: the role may change later.
 */
export const withPermissions = (
  shown: ShownScope,
  next: ReadonlySet<Permission>,
  along: ReadonlySet<Permission> = shown.along,
): ScopeDraft => {
  const { role, rolePermissions } = shown;
  if (role === null) return byHand(shown, next, along);
  if (rolePermissions === undefined) return draftOf(shown.scope, role, next, along);
  const keeps = [...rolePermissions].every((id) => next.has(id));
  return keeps
    ? draftOf(
        shown.scope,
        role,
        [...next].filter((id) => !rolePermissions.has(id) || shown.beside.has(id)),
        along,
      )
    : draftOf(shown.scope, null, next, along);
};

/** `scope` following `role` alone. */
export const filledWith = (scope: string, role: string): ScopeDraft =>
  draftOf(scope, role, NOTHING);

/** What the token holds on `shown`'s place, in catalog order. */
export const grantedOn = (shown: ShownScope): ReadonlyArray<Permission> =>
  Permissions.sorted(shown.permissions);

/**
 * How many permissions the token holds on `shown`'s place, counted as the outline ticks them: the
 * floor comes with anything held there, a role included.
 */
export const countOn = (shown: ShownScope): number =>
  shown.permissions.size +
  Permissions.FLOOR.filter(
    (id) => !shown.permissions.has(id) && brought(shown.permissions, id, shown.role !== null),
  ).length;

const sameSet = (a: ReadonlySet<Permission>, b: ReadonlySet<Permission>) =>
  a.size === b.size && [...a].every((id) => b.has(id));

/**
 * `drafts`, each back as it was in `origin` where it comes to the same again: a tick undone leaves
 * the grants exactly as they were stored, not each permission they include spelled out.
 */
export const undone = (
  drafts: ReadonlyArray<ScopeDraft>,
  origin: ReadonlyArray<ScopeDraft>,
): ReadonlyArray<ScopeDraft> =>
  drafts.map((draft) => {
    const was = origin.find((each) => each.scope === draft.scope);
    if (was === undefined || was.role !== draft.role) return draft;
    const comesTo = (each: ScopeDraft) => settled(each.beside, each.role !== null);
    return sameSet(comesTo(was), comesTo(draft)) ? was : draft;
  });

/** The grants a token gets from its drafts: the role a scope follows, and each permission beside it. */
export const grantsOfDrafts = (drafts: ReadonlyArray<ScopeDraft>): ReadonlyArray<TokenGrant> =>
  drafts.flatMap((draft): ReadonlyArray<TokenGrant> => [
    ...(draft.role === null ? [] : [{ scope: draft.scope, roleId: draft.role }]),
    ...Permissions.sorted(draft.beside).map((permission) => ({ scope: draft.scope, permission })),
  ]);

/**
 * What a token granted `permission` on `scope` holds by it: the permission itself, or, granted
 * below its reach, what of all it includes does anything there.
 */
export const workingOn = (scope: string, permission: Permission): ReadonlySet<Permission> => {
  const itself = placed(scope, [permission]);
  return itself.size > 0 ? itself : placed(scope, Permissions.closed([permission]));
};

/**
 * A token's grants as one draft per place, so a scope the owner leaves alone keeps exactly what it
 * held: its role, read or not, and the permissions beside it, as they were granted. Only what was
 * granted below its reach, and so does nothing there, is left out. A place whose grants all do
 * nothing there is still seen through them, and stays so: saved, it keeps its floor.
 */
export const draftsOfGrants = (grants: ReadonlyArray<TokenGrant>): ReadonlyArray<ScopeDraft> => {
  const drafts = new Map<string, ScopeDraft>();
  for (const grant of grants) {
    const draft = drafts.get(grant.scope) ?? emptyDraft(grant.scope);
    drafts.set(
      grant.scope,
      isPermissionGrant(grant)
        ? {
            ...draft,
            beside: new Set([...draft.beside, ...workingOn(grant.scope, grant.permission)]),
          }
        : { ...draft, role: grant.roleId },
    );
  }
  return [...drafts.values()].map((draft) =>
    draft.role === null && draft.beside.size === 0
      ? { ...draft, beside: placed(draft.scope, Permissions.FLOOR) }
      : draft,
  );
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
