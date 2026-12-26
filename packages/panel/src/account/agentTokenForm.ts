import {
  Access,
  BuiltInRoles,
  Ids,
  Pairings,
  Permissions,
  PermissionScopes,
} from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { UiSchema } from "effect/ui";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { plural } from "../ui/format.ts";
import type { AccessAnswers, Gate } from "./shared/accessGates.ts";
import { type GrantDirectory, permissionsOfRoleIn, rolesOn } from "./shared/grantDirectory.ts";
import { sameGrants, type TokenGrant } from "./shared/grantPlaces.ts";
import type { Permission } from "./shared/permissionCatalogTree.ts";
import {
  countOn,
  draftsOfGrants,
  emptyDraft,
  Expiry,
  filledWith,
  type Gives,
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

export const TokenAccess = UiSchema.TaggedEnum({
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
  /** Follows the account, whatever `access` was chosen before. */
  account: Schema.Boolean,
  access: TokenAccess,
  origin: Schema.Array(ScopeDraft),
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

export const giveChecksOf = (
  request: TokenRequest,
  directory: GrantDirectory,
): ReadonlyArray<Access.Check> =>
  directory.places.flatMap(({ scope }) =>
    rolesOn(directory, scope).map(({ id }) => tokenCheck(request, [{ scope, roleId: id }])),
  );

/** Which role may be given where. `gives` is false for all until the state is `known`. */
export interface Giving {
  readonly state: "known" | "checking" | "failed";
  readonly gives: Gives;
}

export const givingOf = (
  request: TokenRequest,
  directory: GrantDirectory,
  result: AccessAnswers,
): Giving => {
  const checks = giveChecksOf(request, directory);
  const answers = checks.length === 0 ? [] : (retainedQueryValue(result)?.answers ?? []);
  const known =
    !directory.rolesLoading &&
    answers.length === checks.length &&
    checks.every((check, index) => Equal.equals(check, answers[index]?.check));
  if (!known)
    return { state: AsyncResult.isFailure(result) ? "failed" : "checking", gives: () => false };
  const given = answers.flatMap(({ check, decision }) =>
    decision.status === "allow" ? (check.targets.grants ?? []) : [],
  );
  const gives: Gives = (scope, role) =>
    given.some((grant) => grant.scope === scope && "roleId" in grant && grant.roleId === role);
  return { state: "known", gives };
};

export const offersEverywhere = (request: TokenRequest, form: TokenForm) =>
  request._tag !== "Edit" && form.origin.length > 1;

/** Every scope `role` is given on, or `undefined` while that is not known. */
export const everywhereScopes = (
  { places }: GrantDirectory,
  role: string,
  { state, gives }: Giving,
): ReadonlyArray<Access.Scope> | undefined =>
  state === "known" ? widestScopes(places, role, gives) : undefined;

export const startOf = (
  request: TokenRequest,
  directory: GrantDirectory,
  giving: Giving,
): TokenForm | null => {
  if (directory.rolesLoading) return null;
  if (request._tag === "Edit") {
    const drafts = draftsOfGrants(request.token.grants);
    return {
      name: request.token.name,
      expiry: "never",
      account: request.token.followsOwner,
      access: TokenAccess.Scopes({ drafts }),
      origin: drafts,
      custom: null,
    };
  }
  if (giving.state !== "known") return null;
  const drafts = startDrafts(directory.places, giving.gives);
  return {
    name: request._tag === "Pair" ? request.preview.name : "",
    expiry: "30",
    account: false,
    access:
      drafts.length > 1
        ? TokenAccess.Everywhere({ role: BuiltInRoles.VIEWER_ROLE_ID })
        : TokenAccess.Scopes({ drafts }),
    origin: drafts,
    custom: null,
  };
};

export const draftsOf = (access: TokenAccess): ReadonlyArray<ScopeDraft> =>
  access._tag === "Scopes" ? access.drafts : [];

const withDrafts = (
  form: TokenForm,
  change: (drafts: ReadonlyArray<ScopeDraft>) => ReadonlyArray<ScopeDraft>,
): TokenForm =>
  form.access._tag === "Scopes"
    ? { ...form, access: TokenAccess.Scopes({ drafts: change(form.access.drafts) }) }
    : form;

const isEverywhereRole = Schema.is(EverywhereRole);

export const toEverywhere = (
  form: TokenForm,
  directory: GrantDirectory,
  giving: Giving,
): TokenForm => {
  if (form.access._tag !== "Scopes") return form;
  const [only, ...others] = shownDraftsOf(form.access.drafts, directory);
  const alone = only !== undefined && others.length === 0 && only.extras.length === 0;
  const role = alone && isEverywhereRole(only.role) ? only.role : null;
  const given = role === null ? [] : (everywhereScopes(directory, role, giving) ?? []);
  return {
    ...form,
    access: TokenAccess.Everywhere({ role: given.length === 0 ? null : role }),
    custom: null,
  };
};

const draftWith = (scope: Access.Scope, role: EverywhereRole | null) =>
  role === null ? emptyDraft(scope) : filledWith(scope, Ids.RoleId.make(role));

export const toScopes = (form: TokenForm, directory: GrantDirectory, giving: Giving): TokenForm => {
  if (form.access._tag !== "Everywhere") return form;
  const { role } = form.access;
  const scopes =
    role === null
      ? form.origin.map(({ scope }) => scope)
      : everywhereScopes(directory, role, giving);
  if (scopes === undefined || scopes.length === 0) return form;
  const drafts = scopes.map((scope) => draftWith(scope, role));
  return { ...form, access: TokenAccess.Scopes({ drafts }), custom: null };
};

export const withEverywhereRole = (form: TokenForm, role: EverywhereRole): TokenForm =>
  form.access._tag === "Everywhere" ? { ...form, access: TokenAccess.Everywhere({ role }) } : form;

/** Moves one row, or all of Everywhere when `from` is `null`, to `scope`. */
export const withScope = (
  form: TokenForm,
  { gives }: Giving,
  from: Access.Scope | null,
  scope: Access.Scope,
): TokenForm => {
  if (form.access._tag === "Everywhere") {
    const drafts = [movedTo(draftWith(scope, form.access.role), scope, gives)];
    return { ...form, access: TokenAccess.Scopes({ drafts }), custom: null };
  }
  if (draftsOf(form.access).some((draft) => draft.scope === scope)) return form;
  const stored = form.origin.find((draft) => draft.scope === scope)?.stored ?? [];
  const moved = withDrafts(form, (drafts) =>
    drafts.map((draft) =>
      draft.scope === from ? { ...movedTo(draft, scope, gives), stored } : draft,
    ),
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
  { account, access }: TokenForm,
  directory: GrantDirectory,
  giving: Giving,
): ReadonlyArray<TokenGrant> | undefined => {
  if (account) return [];
  return TokenAccess.match(access, {
    Everywhere: ({ role }) =>
      role === null
        ? undefined
        : everywhereScopes(directory, role, giving)?.map((scope) => ({
            scope,
            roleId: Ids.RoleId.make(role),
          })),
    Scopes: ({ drafts }) => (drafts.some(isUndecided) ? undefined : grantsOfDrafts(drafts)),
  });
};

export const isRegranted = (
  { account, origin }: TokenForm,
  grants: ReadonlyArray<TokenGrant> | undefined,
) => !account && (grants === undefined || !sameGrants(grants, grantsOfDrafts(origin)));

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
): ReadonlyArray<Access.Check> =>
  draftsOf(access).flatMap(({ scope }) =>
    custom?.scope === scope
      ? offeredOn(scope).map((permission) => tokenCheck(request, [{ scope, permission }]))
      : [],
  );

export const reachOf = ({ places }: GrantDirectory, scopes: ReadonlyArray<Access.Scope>) => {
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
  text: state === "denied" ? "You can’t give all of this access." : (reason ?? ""),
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

export const statusOf = (
  request: TokenRequest,
  form: TokenForm,
  directory: GrantDirectory,
  grants: ReadonlyArray<TokenGrant> | undefined,
  whole: Gate,
  outdated: boolean,
): TokenFormStatus => {
  if (outdated) return hint("This token changed.");
  const token = tokenOf(request);
  const { account, access } = form;
  const name = form.name.trim();
  const regranted = isRegranted(form, grants);
  if (Str.isEmpty(name)) return hint("Name the token.");
  if (token !== null && name === token.name && !regranted) return hint("Nothing changed yet.");
  if (grants === undefined && access._tag === "Everywhere" && access.role !== null)
    return refused(whole);
  if (grants === undefined)
    return hint(draftsOf(access).length > 1 ? "Choose a role on each scope." : "Choose a role.");
  if (token === null && !account && grants.length === 0)
    return hint(access._tag === "Everywhere" ? "Choose another role." : "Add a scope.");
  if (!whole.allowed) return refused(whole);
  if (token !== null && !regranted) return ready("Only the name changes.");
  if (account)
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
