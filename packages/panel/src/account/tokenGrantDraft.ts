import { Access, BuiltInRoles, Ids, Permissions, PermissionScopes } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { isPermissionGrant, type Place, type TokenGrant } from "../access/grantScopes.ts";
import { brought, isFloor, settled } from "../access/permissionCatalogTree.ts";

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

/** A role that may not be given on `scope` is left behind, with all that was chosen beside it. */
export const movedTo = (draft: ScopeDraft, scope: Access.Scope, gives: Gives): ScopeDraft =>
  draft.role === null || gives(scope, draft.role)
    ? draftOf(scope, draft.role, draft.beside)
    : emptyDraft(scope);

export const isUndecided = ({ role, beside }: ScopeDraft) => role === null && beside.size === 0;

export const topmostOf = (held: Iterable<Permission>): ReadonlyArray<Permission> => {
  const ids = Permissions.sorted(held).filter((id) => !isFloor(id));
  return ids.filter(
    (id) => !ids.some((other) => other !== id && Permissions.closed([other]).has(id)),
  );
};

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

export type Gives = (scope: Access.Scope, role: string) => boolean;

const widest = (
  places: ReadonlyArray<Place>,
  roots: ReadonlyArray<Place>,
  may: (scope: Access.Scope) => boolean,
): ReadonlyArray<Access.Scope> =>
  roots.flatMap(({ scope }) =>
    may(scope)
      ? [scope]
      : widest(
          places,
          places.filter(({ within }) => within.at(-1) === scope),
          may,
        ),
  );

export const widestScopes = (
  places: ReadonlyArray<Place>,
  role: string,
  gives: Gives,
): ReadonlyArray<Access.Scope> => {
  const node = places.filter(({ kind }) => kind === "node");
  const roots = node.length > 0 ? node : places.filter(({ kind }) => kind === "org");
  return widest(places, roots, (scope) => gives(scope, role));
};

export const startDrafts = (
  places: ReadonlyArray<Place>,
  gives: Gives,
): ReadonlyArray<ScopeDraft> => {
  const held = widestScopes(places, Access.VIEWER_ROLE_ID, gives);
  if (held.length > 0) return held.map((scope) => filledWith(scope, Access.VIEWER_ROLE_ID));
  return gives(Access.NODE_SCOPE, Access.NODE_VIEWER_ROLE_ID)
    ? [filledWith(Access.NODE_SCOPE, Access.NODE_VIEWER_ROLE_ID)]
    : [];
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
