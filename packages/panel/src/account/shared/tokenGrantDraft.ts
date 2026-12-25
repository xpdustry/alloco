import { Access, BuiltInRoles, Ids, Permissions, PermissionScopes } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { isPermissionGrant, type Place, type TokenGrant } from "./grantPlaces.ts";
import { brought, isFloor, settled } from "./permissionCatalogTree.ts";

type Permission = Permissions.PermissionId;

const NOTHING: ReadonlySet<Permission> = new Set();

const PermissionSet = Schema.ReadonlySet(Access.Permission);

export const ScopeDraft = Schema.Struct({
  scope: Access.Scope,
  role: Schema.NullOr(Ids.RoleId),
  beside: PermissionSet,
  along: PermissionSet,
  sees: Schema.NullOr(Access.Permission),
  stored: Schema.Array(Access.TokenGrant),
});
export type ScopeDraft = typeof ScopeDraft.Type;

export type PermissionsOfRole = (
  scope: Access.Scope,
  role: Ids.RoleId,
) => ReadonlySet<Permission> | undefined;

export interface ShownScope extends ScopeDraft {
  readonly rolePermissions: ReadonlySet<Permission> | undefined;
  readonly permissions: ReadonlySet<Permission>;
  readonly extras: ReadonlyArray<Permission>;
}

const placed = (scope: string, held: Iterable<Permission>): ReadonlySet<Permission> => {
  const kind = PermissionScopes.kindOfScope(scope);
  return new Set([...held].filter((id) => PermissionScopes.reaches(id, kind)));
};

const draftOf = (
  scope: Access.Scope,
  role: Ids.RoleId | null,
  beside: Iterable<Permission>,
  along: ReadonlySet<Permission> = NOTHING,
  sees: Permission | null = null,
): ScopeDraft => ({ scope, role, beside: placed(scope, beside), along, sees, stored: [] });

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
          [...Permissions.closed(draft.beside)].filter((id) => rolePermissions?.has(id) !== true),
        );
  const along = new Set(
    [...draft.along].filter((id) => permissions.has(id) && rolePermissions?.has(id) !== true),
  );
  return { ...draft, along, rolePermissions, permissions, extras };
};

export const emptyDraft = (scope: Access.Scope): ScopeDraft => draftOf(scope, null, NOTHING);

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

export const withPermissions = (
  shown: ShownScope,
  next: ReadonlySet<Permission>,
  along: ReadonlySet<Permission> = shown.along,
): ScopeDraft => ({ ...holding(shown, next, along), stored: shown.stored });

const holding = (
  shown: ShownScope,
  next: ReadonlySet<Permission>,
  along: ReadonlySet<Permission>,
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

export const filledWith = (scope: Access.Scope, role: Ids.RoleId): ScopeDraft =>
  draftOf(scope, role, NOTHING);

export const refilledWith = (draft: ScopeDraft, role: Ids.RoleId): ScopeDraft => ({
  ...filledWith(draft.scope, role),
  stored: draft.stored,
});

export const grantedOn = (shown: ShownScope): ReadonlyArray<Permission> =>
  Permissions.sorted(shown.permissions);

export const countOn = (shown: ShownScope): number =>
  shown.permissions.size +
  Permissions.FLOOR.filter(
    (id) => !shown.permissions.has(id) && brought(shown.permissions, id, shown.role !== null),
  ).length;

const sameSet = (a: ReadonlySet<Permission>, b: ReadonlySet<Permission>) =>
  a.size === b.size && [...a].every((id) => b.has(id));

export const workingOn = (scope: string, permission: Permission): ReadonlySet<Permission> => {
  const itself = placed(scope, [permission]);
  return itself.size > 0 ? itself : placed(scope, Permissions.closed([permission]));
};

export const draftsOfGrants = (grants: ReadonlyArray<TokenGrant>): ReadonlyArray<ScopeDraft> => {
  const drafts = new Map<string, ScopeDraft>();
  for (const grant of grants) {
    const known = drafts.get(grant.scope) ?? emptyDraft(grant.scope);
    const draft = { ...known, stored: [...known.stored, grant] };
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

const asStored = (draft: ScopeDraft): boolean => {
  const [was] = draftsOfGrants(draft.stored);
  const comesTo = (each: ScopeDraft) => settled(each.beside, each.role !== null);
  return was !== undefined && was.role === draft.role && sameSet(comesTo(was), comesTo(draft));
};

const keptOf = (draft: ScopeDraft): ReadonlyArray<TokenGrant> =>
  asStored(draft)
    ? draft.stored
    : draft.stored.filter((grant) => {
        if (!isPermissionGrant(grant)) return grant.roleId === draft.role;
        const works = workingOn(draft.scope, grant.permission);
        return works.size > 0 && [...works].every((id) => draft.beside.has(id));
      });

const givenBy = (grants: ReadonlyArray<TokenGrant>): ReadonlySet<Permission> =>
  new Set(
    grants.flatMap((grant) =>
      isPermissionGrant(grant) ? [grant.permission, ...Permissions.closed([grant.permission])] : [],
    ),
  );

export const keptOn = (shown: ShownScope): ReadonlySet<Permission> => {
  const kept = keptOf(shown);
  const follows = kept.some((grant) => !isPermissionGrant(grant));
  return new Set([...givenBy(kept), ...(follows ? (shown.rolePermissions ?? []) : [])]);
};

export const grantsOfDrafts = (drafts: ReadonlyArray<ScopeDraft>): ReadonlyArray<TokenGrant> =>
  drafts.flatMap((draft): ReadonlyArray<TokenGrant> => {
    if (asStored(draft)) return draft.stored;
    const { scope, role } = draft;
    const kept = keptOf(draft);
    const given = givenBy(kept);
    return [
      ...(role === null || kept.some((grant) => !isPermissionGrant(grant))
        ? []
        : [{ scope, roleId: role }]),
      ...kept,
      ...Permissions.sorted(draft.beside)
        .filter((permission) => !given.has(permission))
        .map((permission) => ({ scope, permission })),
    ];
  });

export const viewerOn = (place: Pick<Place, "kind">) =>
  place.kind === "node" ? Access.NODE_VIEWER_ROLE_ID : Access.VIEWER_ROLE_ID;

export type MayView = (scope: Access.Scope) => boolean | undefined;

const widest = (
  places: ReadonlyArray<Place>,
  roots: ReadonlyArray<Place>,
  mayView: MayView,
  settledUnder: (scope: Access.Scope) => boolean,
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

export const startDrafts = (
  places: ReadonlyArray<Place>,
  org: Ids.OrgId | null,
  mayView: MayView,
  settledUnder: (scope: Access.Scope) => boolean,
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

export const isBuiltInRole = (role: string) =>
  BuiltInRoles.ALL_ROLES.some((each) => each.id === role);

export const MAX_TOKEN_NAME = 64;

const EXPIRY_DAYS = { "7": 7, "30": 30, "90": 90 } as const;

export const Expiry = Schema.Literals(["7", "30", "90", "never"]);
export type Expiry = typeof Expiry.Type;

export const EXPIRIES: ReadonlyArray<{ readonly value: Expiry; readonly label: string }> = [
  { value: "7", label: "7d" },
  { value: "30", label: "30d" },
  { value: "90", label: "90d" },
  { value: "never", label: "Never" },
];

export const expiresAtOf = (expiry: Expiry, now: DateTime.Utc): DateTime.Utc | null =>
  expiry === "never" ? null : DateTime.add(now, { days: EXPIRY_DAYS[expiry] });
