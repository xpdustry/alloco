import {
  Access,
  BuiltInRoles,
  Ids,
  Pairings,
  Permissions,
  PermissionScopes,
} from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { UiSchema } from "effect/ui";

import { plural } from "../ui/format.ts";
import { CHECKING, type Gate } from "./shared/accessGates.ts";
import { BUILT_IN_ROLES } from "./shared/accessRoles.ts";
import { type GrantDirectory, permissionsOfRoleIn, rolesOn } from "./shared/grantDirectory.ts";
import { placeLabel, sameGrants, type TokenGrant } from "./shared/grantPlaces.ts";
import type { Permission } from "./shared/permissionCatalogTree.ts";
import {
  countOn,
  draftsOfGrants,
  emptyDraft,
  Expiry,
  filledWith,
  grantsOfDrafts,
  isUndecided,
  movedTo,
  ScopeDraft,
  type ShownScope,
  shownOf,
  startDrafts,
  widestScopes,
} from "./shared/tokenGrantDraft.ts";

export const TokenRequest = UiSchema.TaggedEnum({
  Mint: {},
  Edit: { token: Access.AgentToken },
  Pair: { code: Schema.String, preview: Pairings.PairingPreview },
});
export type TokenRequest = typeof TokenRequest.Type;

export const EverywhereRole = Schema.Literals([
  BuiltInRoles.OWNER_ROLE_ID,
  BuiltInRoles.HOST_ROLE_ID,
  BuiltInRoles.MAINTAINER_ROLE_ID,
  BuiltInRoles.OPERATOR_ROLE_ID,
  BuiltInRoles.VIEWER_ROLE_ID,
]);
export type EverywhereRole = typeof EverywhereRole.Type;

const RoleAccess = UiSchema.TaggedEnum({
  Everywhere: { role: Schema.NullOr(EverywhereRole) },
  Scopes: { drafts: Schema.Array(ScopeDraft) },
});
type RoleAccess = typeof RoleAccess.Type;

export const TokenAccess = UiSchema.TaggedEnum({
  Account: { instead: RoleAccess },
  Everywhere: { role: Schema.NullOr(EverywhereRole) },
  Scopes: { drafts: Schema.Array(ScopeDraft) },
});
type TokenAccess = typeof TokenAccess.Type;

export const ACCESS_KINDS = [
  { value: "role", label: "By role" },
  { value: "account", label: "Same as my account" },
] as const;

export const TokenForm = Schema.Struct({
  name: Schema.String,
  expiry: Expiry,
  access: TokenAccess,
  origin: Schema.Array(ScopeDraft),
  unsure: Schema.Boolean,
  custom: Schema.NullOr(Schema.Struct({ scope: Access.Scope, open: Schema.Boolean })),
});
export type TokenForm = typeof TokenForm.Type;

export const tokenOf = (request: TokenRequest) => (request._tag === "Edit" ? request.token : null);

export const tokenCheck = (
  request: TokenRequest,
  grants?: ReadonlyArray<TokenGrant>,
): Access.Check =>
  request._tag === "Edit"
    ? {
        action: "token.update",
        targets: { resource: request.token.id, ...(grants === undefined ? {} : { grants }) },
      }
    : { action: "token.mint", targets: { grants: grants ?? [] } };

const giveCheck = (scope: Access.Scope, roleId: Ids.RoleId): Access.Check => ({
  action: "token.mint",
  targets: { grants: [{ scope, roleId }] },
});

export const startChecksOf = ({ places }: GrantDirectory): ReadonlyArray<Access.Check> =>
  places.flatMap(({ scope, kind }) => [
    giveCheck(scope, Access.VIEWER_ROLE_ID),
    ...(kind === "node" ? [giveCheck(scope, Access.NODE_VIEWER_ROLE_ID)] : []),
  ]);

export const everywhereChecksOf = ({ places }: GrantDirectory): ReadonlyArray<Access.Check> =>
  BUILT_IN_ROLES.flatMap(({ id }) => places.map(({ scope }) => giveCheck(scope, id)));

export type GateOn = (check: Access.Check) => Gate;

const mayGiveBy =
  (gateOn: GateOn) =>
  (scope: Access.Scope, role: Ids.RoleId): boolean | undefined => {
    const gate = gateOn(giveCheck(scope, role));
    return gate.state === "checking" ? undefined : gate.allowed;
  };

const settledIn =
  ({ unread }: GrantDirectory) =>
  (scope: Access.Scope) =>
    !unread.includes(scope);

export const offersEverywhere = (request: TokenRequest, form: TokenForm) =>
  request._tag !== "Edit" && form.origin.length > 1;

/** Every scope `role` is given on, or `undefined` until the node has answered for all of them. */
export const everywhereScopes = (
  directory: GrantDirectory,
  role: EverywhereRole,
  gateOn: GateOn,
): ReadonlyArray<Access.Scope> | undefined =>
  widestScopes(directory.places, Ids.RoleId.make(role), mayGiveBy(gateOn), settledIn(directory));

export const startOf = (
  request: TokenRequest,
  directory: GrantDirectory,
  gateOn: GateOn,
): TokenForm | null => {
  if (request._tag === "Edit") {
    if (directory.rolesLoading) return null;
    const drafts = draftsOfGrants(request.token.grants);
    const scopes = RoleAccess.Scopes({ drafts });
    return {
      name: request.token.name,
      expiry: "never",
      access: request.token.followsOwner ? TokenAccess.Account({ instead: scopes }) : scopes,
      origin: drafts,
      unsure: false,
      custom: null,
    };
  }
  if (directory.orgsLoading) return null;
  const drafts = startDrafts(directory.places, mayGiveBy(gateOn), settledIn(directory));
  if (drafts === undefined) return null;
  return {
    name: request._tag === "Pair" ? request.preview.name : "",
    expiry: "30",
    access:
      drafts.length > 1
        ? TokenAccess.Everywhere({ role: BuiltInRoles.VIEWER_ROLE_ID })
        : TokenAccess.Scopes({ drafts }),
    origin: drafts,
    unsure:
      directory.problem !== null ||
      startChecksOf(directory).some((check) => gateOn(check).state === "failed"),
    custom: null,
  };
};

const draftsOf = (access: TokenAccess): ReadonlyArray<ScopeDraft> =>
  access._tag === "Scopes" ? access.drafts : [];

const withDrafts = (
  form: TokenForm,
  change: (drafts: ReadonlyArray<ScopeDraft>) => ReadonlyArray<ScopeDraft>,
): TokenForm =>
  form.access._tag === "Scopes"
    ? { ...form, access: TokenAccess.Scopes({ drafts: change(form.access.drafts) }) }
    : form;

export const withKind = (form: TokenForm, account: boolean): TokenForm => {
  const { access } = form;
  if (access._tag === "Account") return account ? form : { ...form, access: access.instead };
  return account ? { ...form, access: TokenAccess.Account({ instead: access }) } : form;
};

const isEverywhereRole = Schema.is(EverywhereRole);

export const toEverywhere = (form: TokenForm, directory: GrantDirectory): TokenForm => {
  if (form.access._tag !== "Scopes") return form;
  const [only, ...others] = shownDraftsOf(form.access.drafts, directory);
  const kept = only !== undefined && others.length === 0 && only.extras.length === 0;
  const role = kept && isEverywhereRole(only.role) ? only.role : null;
  return { ...form, access: TokenAccess.Everywhere({ role }), custom: null };
};

export const toScopes = (form: TokenForm, directory: GrantDirectory, gateOn: GateOn): TokenForm => {
  if (form.access._tag !== "Everywhere") return form;
  const { role } = form.access;
  const scopes =
    role === null
      ? form.origin.map(({ scope }) => scope)
      : everywhereScopes(directory, role, gateOn);
  if (scopes === undefined || scopes.length === 0) return form;
  const drafts = scopes.map((scope) =>
    role === null ? emptyDraft(scope) : filledWith(scope, Ids.RoleId.make(role)),
  );
  return { ...form, access: TokenAccess.Scopes({ drafts }), custom: null };
};

export const withEverywhereRole = (form: TokenForm, role: EverywhereRole): TokenForm =>
  form.access._tag === "Everywhere" ? { ...form, access: TokenAccess.Everywhere({ role }) } : form;

/** Moves one row, or all of Everywhere when `from` is `null`, to `scope`. */
export const withScope = (
  form: TokenForm,
  directory: GrantDirectory,
  from: Access.Scope | null,
  scope: Access.Scope,
): TokenForm => {
  if (form.access._tag === "Everywhere") {
    const { role } = form.access;
    const draft = role === null ? emptyDraft(scope) : filledWith(scope, Ids.RoleId.make(role));
    return { ...form, access: TokenAccess.Scopes({ drafts: [draft] }), custom: null };
  }
  const drafts = draftsOf(form.access);
  if (drafts.some((draft) => draft.scope === scope)) return form;
  const known = rolesOn(directory, scope);
  const stored = form.origin.find((draft) => draft.scope === scope)?.stored ?? [];
  const moved = withDrafts(form, () =>
    drafts.map((draft) => {
      if (draft.scope !== from) return draft;
      const carries = draft.role === null || known.some(({ id }) => id === draft.role);
      return { ...(carries ? movedTo(draft, scope) : emptyDraft(scope)), stored };
    }),
  );
  const { custom } = form;
  return custom?.scope === from ? { ...moved, custom: { ...custom, scope } } : moved;
};

export const withScopeAdded = (form: TokenForm, scope: Access.Scope): TokenForm =>
  withDrafts(form, (drafts) => {
    if (drafts.some((draft) => draft.scope === scope)) return drafts;
    const stored = form.origin.find((draft) => draft.scope === scope)?.stored ?? [];
    return [...drafts, { ...emptyDraft(scope), stored }];
  });

export const withoutScope = (form: TokenForm, scope: Access.Scope): TokenForm =>
  withDrafts(form, (drafts) => drafts.filter((draft) => draft.scope !== scope));

export const editedOn = (
  form: TokenForm,
  directory: GrantDirectory,
  scope: Access.Scope,
  change: (shown: ShownScope) => ScopeDraft,
): TokenForm =>
  withDrafts(form, (drafts) =>
    drafts.map((draft) =>
      draft.scope === scope ? change(shownOf(draft, permissionsOfRoleIn(directory))) : draft,
    ),
  );

/** What the token is given, or `undefined` while part of it is still unanswered or unchosen. */
export const grantsOfForm = (
  { access }: TokenForm,
  directory: GrantDirectory,
  gateOn: GateOn,
): ReadonlyArray<TokenGrant> | undefined =>
  TokenAccess.match(access, {
    Account: () => [],
    Everywhere: ({ role }) =>
      role === null
        ? undefined
        : everywhereScopes(directory, role, gateOn)?.map((scope) => ({
            scope,
            roleId: Ids.RoleId.make(role),
          })),
    Scopes: ({ drafts }) => (drafts.some(isUndecided) ? undefined : grantsOfDrafts(drafts)),
  });

export const isRegranted = (
  { access, origin }: TokenForm,
  grants: ReadonlyArray<TokenGrant> | undefined,
) =>
  access._tag !== "Account" &&
  (grants === undefined || !sameGrants(grants, grantsOfDrafts(origin)));

export const wholeCheckOf = (
  request: TokenRequest,
  form: TokenForm,
  grants: ReadonlyArray<TokenGrant> | undefined,
) => {
  if (grants === undefined) return null;
  return request._tag === "Edit" && !isRegranted(form, grants)
    ? tokenCheck(request)
    : tokenCheck(request, grants);
};

export const shownDraftsOf = (drafts: ReadonlyArray<ScopeDraft>, directory: GrantDirectory) =>
  drafts.map((draft) => shownOf(draft, permissionsOfRoleIn(directory)));

export const offeredOn = (scope: string): ReadonlyArray<Permission> => {
  const kind = PermissionScopes.kindOfScope(scope);
  return Permissions.PERMISSION_IDS.filter((id) => PermissionScopes.reaches(id, kind));
};

export const offerChecksOf = (
  request: TokenRequest,
  { access, custom }: TokenForm,
  directory: GrantDirectory,
): ReadonlyArray<Access.Check> =>
  draftsOf(access).flatMap(({ scope }) => [
    ...rolesOn(directory, scope).map(({ id }) => tokenCheck(request, [{ scope, roleId: id }])),
    ...(custom?.scope === scope
      ? offeredOn(scope).map((permission) => tokenCheck(request, [{ scope, permission }]))
      : []),
  ]);

export interface EverywhereReach {
  readonly on: ReadonlyArray<string>;
  readonly partly: ReadonlyArray<string>;
  readonly missed: ReadonlyArray<string>;
}

export const reachOf = (
  { places }: GrantDirectory,
  scopes: ReadonlyArray<Access.Scope>,
): EverywhereReach => {
  const given = places.filter(({ scope }) => scopes.includes(scope));
  const covers = (scope: Access.Scope) =>
    given.some((place) => place.scope === scope || place.scope === Access.NODE_SCOPE);
  const uncovered = places.filter(({ kind, scope }) => kind === "org" && !covers(scope));
  const isPart = ({ scope }: (typeof places)[number]) =>
    given.some(({ within }) => within.includes(scope));
  const node = places.some(({ kind }) => kind === "node") && !covers(Access.NODE_SCOPE);
  return {
    on: given.map(({ label }) => label),
    partly: uncovered.filter(isPart).map(({ label }) => label),
    missed: [
      ...uncovered.filter((place) => !isPart(place)).map(({ label }) => label),
      ...(node ? ["the node itself"] : []),
    ],
  };
};

export interface TokenFormStatus {
  readonly ready: boolean;
  readonly text: string;
  readonly tone: "hint" | "denied" | "quiet";
}

const hint = (text: string): TokenFormStatus => ({ ready: false, text, tone: "hint" });
const ready = (text: string): TokenFormStatus => ({ ready: true, text, tone: "quiet" });

const refused = ({ state, reason }: Gate): TokenFormStatus => ({
  ready: false,
  text: reason ?? "Permission denied.",
  tone: state === "checking" ? "quiet" : "denied",
});

const countText = (
  drafts: ReadonlyArray<ScopeDraft>,
  directory: GrantDirectory,
  scopes: number,
) => {
  const shown = shownDraftsOf(drafts, directory);
  const permissions = shown.reduce((sum, draft) => sum + countOn(draft), 0);
  const unread = shown.filter(
    ({ role, rolePermissions }) => role !== null && rolePermissions === undefined,
  ).length;
  const held = [
    ...(permissions === 0 && unread > 0 ? [] : [plural(permissions, "permission")]),
    ...(unread === 0 ? [] : [plural(unread, "unreadable role")]),
  ].join(" and ");
  return `${held} on ${plural(scopes, "scope")}.`;
};

const undecidedText = ({ access }: TokenForm, directory: GrantDirectory) => {
  if (access._tag === "Everywhere")
    return access.role === null ? hint("Choose a role.") : refused(CHECKING);
  const [first, ...others] = draftsOf(access).filter(isUndecided);
  return hint(
    first === undefined || others.length === draftsOf(access).length - 1
      ? "Choose a role."
      : `Choose a role on ${placeLabel(directory.places, first.scope)}.`,
  );
};

export const statusOf = (
  request: TokenRequest,
  form: TokenForm,
  directory: GrantDirectory,
  grants: ReadonlyArray<TokenGrant> | undefined,
  whole: Gate,
): TokenFormStatus => {
  const token = tokenOf(request);
  const { access } = form;
  const name = form.name.trim();
  const regranted = isRegranted(form, grants);
  if (Str.isEmpty(name)) return hint("Name the token.");
  if (token !== null && name === token.name && !regranted) return hint("Nothing changed yet.");
  if (grants === undefined) return undecidedText(form, directory);
  if (token === null && access._tag !== "Account" && grants.length === 0)
    return hint(
      access._tag === "Everywhere" ? "You can’t give this role anywhere." : "Add a scope.",
    );
  if (!whole.allowed) return refused(whole);
  if (token !== null && !regranted) return ready("Only the name changes.");
  if (access._tag === "Account")
    return ready(
      `Follows your account permissions until ${form.expiry === "never" ? "revoked" : "expiry"}.`,
    );
  if (grants.length === 0) return ready("Removes every permission.");
  const scopes = new Set(grants.map(({ scope }) => scope)).size;
  return ready(countText(draftsOfGrants(grants), directory, scopes));
};

export const laterExpiries = (expiresAt: DateTime.Utc, now: DateTime.Utc) =>
  Expiry.literals.filter((expiry) => {
    if (expiry === "never") return true;
    return DateTime.isGreaterThan(DateTime.add(now, { days: Number(expiry) }), expiresAt);
  });
