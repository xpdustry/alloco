import { Access, type Ids, Pairings, Permissions, PermissionScopes } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { UiSchema } from "effect/ui";

import { plural } from "../ui/format.ts";
import type { Gate } from "./shared/accessGates.ts";
import { BUILT_IN_ROLES } from "./shared/accessRoles.ts";
import { type GrantDirectory, permissionsOfRoleIn, rolesOn } from "./shared/grantDirectory.ts";
import { sameGrants, type TokenGrant } from "./shared/grantPlaces.ts";
import type { Permission } from "./shared/permissionCatalogTree.ts";
import {
  countOn,
  draftsOfGrants,
  Expiry,
  everywhereWith,
  grantsOfDrafts,
  ScopeDraft,
  type ShownScope,
  shownOf,
  startDrafts,
} from "./shared/tokenGrantDraft.ts";

export const TokenRequest = UiSchema.TaggedEnum({
  Mint: {},
  Edit: { token: Access.AgentToken },
  Pair: { code: Schema.String, preview: Pairings.PairingPreview },
});
export type TokenRequest = typeof TokenRequest.Type;

export const TokenAccessKind = Schema.Literals(["role", "account"]);
export type TokenAccessKind = typeof TokenAccessKind.Type;

export const ACCESS_KINDS: ReadonlyArray<{
  readonly value: TokenAccessKind;
  readonly label: string;
}> = [
  { value: "role", label: "By role" },
  { value: "account", label: "Same as my account" },
];

export const EVERYWHERE = "everywhere";

export const TokenForm = Schema.Struct({
  name: Schema.String,
  expiry: Expiry,
  kind: TokenAccessKind,
  everywhere: Schema.Boolean,
  drafts: Schema.Array(ScopeDraft),
  origin: Schema.Array(ScopeDraft),
  unsure: Schema.Boolean,
  custom: Schema.NullOr(Schema.String),
  customOpen: Schema.Boolean,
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

export const giveCheck = (scope: Access.Scope, roleId: Ids.RoleId): Access.Check => ({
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

type GateOn = (check: Access.Check) => Gate;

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

export const everywhereDrafts = (directory: GrantDirectory, role: Ids.RoleId, gateOn: GateOn) =>
  everywhereWith(directory.places, role, mayGiveBy(gateOn), settledIn(directory));

export const startOf = (
  request: TokenRequest,
  directory: GrantDirectory,
  gateOn: GateOn,
): TokenForm | null => {
  if (request._tag === "Edit") {
    if (directory.rolesLoading) return null;
    const drafts = draftsOfGrants(request.token.grants);
    return {
      name: request.token.name,
      expiry: "never",
      kind: request.token.followsOwner ? "account" : "role",
      everywhere: false,
      drafts,
      origin: drafts,
      unsure: false,
      custom: null,
      customOpen: false,
    };
  }
  if (directory.orgsLoading) return null;
  const drafts = startDrafts(directory.places, mayGiveBy(gateOn), settledIn(directory));
  if (drafts === undefined) return null;
  return {
    name: request._tag === "Pair" ? request.preview.name : "",
    expiry: "30",
    kind: "role",
    everywhere: drafts.length > 1,
    drafts,
    origin: drafts,
    unsure:
      directory.problem !== null ||
      startChecksOf(directory).some((check) => gateOn(check).state === "failed"),
    custom: null,
    customOpen: false,
  };
};

export const grantsOfForm = ({ kind, drafts }: TokenForm): ReadonlyArray<TokenGrant> =>
  kind === "account" ? [] : grantsOfDrafts(drafts);

export const isRegranted = (form: TokenForm) =>
  form.kind !== "account" && !sameGrants(grantsOfForm(form), grantsOfDrafts(form.origin));

export const wholeCheckOf = (request: TokenRequest, form: TokenForm) =>
  request._tag === "Edit" && !isRegranted(form)
    ? tokenCheck(request)
    : tokenCheck(request, grantsOfForm(form));

const shownDraftsOf = (form: TokenForm, directory: GrantDirectory) =>
  form.drafts.map((draft) => shownOf(draft, permissionsOfRoleIn(directory)));

export interface AccessRow {
  readonly key: string;
  readonly shown: ShownScope;
  readonly scopes: ReadonlyArray<Access.Scope>;
}

const KINDS = ["node", "org", "project", "unit"] as const;

const depthOf = ({ scope }: ShownScope) => KINDS.indexOf(PermissionScopes.kindOfScope(scope));

export const rowsOf = (form: TokenForm, directory: GrantDirectory): ReadonlyArray<AccessRow> => {
  const shown = shownDraftsOf(form, directory);
  if (!form.everywhere)
    return shown.map((each) => ({ key: each.scope, shown: each, scopes: [each.scope] }));
  const [outermost] = shown.toSorted((a, b) => depthOf(a) - depthOf(b));
  return outermost === undefined
    ? []
    : [{ key: EVERYWHERE, shown: outermost, scopes: form.drafts.map(({ scope }) => scope) }];
};

export const inRow = (form: TokenForm, key: string) => (draft: ScopeDraft) =>
  form.everywhere || draft.scope === key;

export const offeredOn = (scope: string): ReadonlyArray<Permission> => {
  const kind = PermissionScopes.kindOfScope(scope);
  return Permissions.PERMISSION_IDS.filter((id) => PermissionScopes.reaches(id, kind));
};

export const permissionCheckOf = (
  request: TokenRequest,
  { scopes }: AccessRow,
  permission: Permission,
) =>
  tokenCheck(
    request,
    scopes
      .filter((scope) => PermissionScopes.reaches(permission, PermissionScopes.kindOfScope(scope)))
      .map((scope) => ({ scope, permission })),
  );

export const offerChecksOf = (
  request: TokenRequest,
  form: TokenForm,
  directory: GrantDirectory,
): ReadonlyArray<Access.Check> =>
  form.kind === "account"
    ? []
    : rowsOf(form, directory).flatMap((row) => [
        ...(form.everywhere
          ? []
          : rolesOn(directory, row.shown.scope).map(({ id }) =>
              tokenCheck(request, [{ scope: row.shown.scope, roleId: id }]),
            )),
        ...(form.custom === row.key
          ? offeredOn(row.shown.scope).map((permission) =>
              permissionCheckOf(request, row, permission),
            )
          : []),
      ]);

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

const reachText = (form: TokenForm, directory: GrantDirectory) => {
  const shown = shownDraftsOf(form, directory);
  const permissions = shown.reduce((sum, draft) => sum + countOn(draft), 0);
  const unread = shown.filter(
    ({ role, rolePermissions }) => role !== null && rolePermissions === undefined,
  ).length;
  const scopes = new Set(grantsOfForm(form).map(({ scope }) => scope)).size;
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
  whole: Gate,
): TokenFormStatus => {
  const token = tokenOf(request);
  const name = form.name.trim();
  const grants = grantsOfForm(form);
  const regranted = isRegranted(form);
  if (Str.isEmpty(name)) return hint("Name the token.");
  if (token !== null && name === token.name && !regranted) return hint("Nothing changed yet.");
  if (token === null && form.kind !== "account" && grants.length === 0)
    return hint("Choose a role or at least one permission.");
  if (!whole.allowed) return refused(whole);
  if (token !== null && !regranted) return ready("Only the name changes.");
  if (form.kind === "account")
    return ready(
      `Follows your account permissions until ${form.expiry === "never" ? "revoked" : "expiry"}.`,
    );
  return ready(grants.length === 0 ? "Removes every permission." : reachText(form, directory));
};

export const laterExpiries = (expiresAt: DateTime.Utc, now: DateTime.Utc) =>
  Expiry.literals.filter((expiry) => {
    if (expiry === "never") return true;
    return DateTime.isGreaterThan(DateTime.add(now, { days: Number(expiry) }), expiresAt);
  });
