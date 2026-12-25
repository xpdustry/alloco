import { Access, Pairings, Permissions, PermissionScopes } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { UiSchema } from "effect/ui";

import { plural } from "../ui/format.ts";
import type { Gate } from "./shared/accessGates.ts";
import { type GrantDirectory, permissionsOfRoleIn, rolesOn } from "./shared/grantDirectory.ts";
import { NODE_SCOPE, sameGrants, type TokenGrant } from "./shared/grantPlaces.ts";
import type { Permission } from "./shared/permissionCatalogTree.ts";
import {
  countOn,
  draftsOfGrants,
  Expiry,
  filledWith,
  grantsOfDrafts,
  ScopeDraft,
  shownOf,
  startDrafts,
  viewerOn,
} from "./shared/tokenGrantDraft.ts";

export const TokenRequest = UiSchema.TaggedEnum({
  Mint: {},
  Edit: { token: Access.AgentToken },
  Pair: { code: Schema.String, preview: Pairings.PairingPreview },
});
export type TokenRequest = typeof TokenRequest.Type;

export const TokenAccessKind = Schema.Literals(["read", "account", "choose"]);
export type TokenAccessKind = typeof TokenAccessKind.Type;

export const ACCESS_KINDS: ReadonlyArray<{
  readonly value: TokenAccessKind;
  readonly label: string;
}> = [
  { value: "read", label: "Read-only, for agents" },
  { value: "account", label: "Same as my account" },
  { value: "choose", label: "Choose" },
];

export const TokenForm = Schema.Struct({
  name: Schema.String,
  expiry: Expiry,
  kind: TokenAccessKind,
  drafts: Schema.Array(ScopeDraft),
  origin: Schema.Array(ScopeDraft),
  unsure: Schema.Boolean,
  scope: Schema.NullOr(Access.Scope),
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

export const viewCheckOf = (place: GrantDirectory["places"][number]): Access.Check => ({
  action: "token.mint",
  targets: { grants: [{ scope: place.scope, roleId: viewerOn(place) }] },
});

export const startOf = (
  request: TokenRequest,
  directory: GrantDirectory,
  gateOn: (check: Access.Check) => Gate,
): TokenForm | null => {
  if (request._tag === "Edit") {
    if (directory.rolesLoading) return null;
    const drafts = draftsOfGrants(request.token.grants);
    return {
      name: request.token.name,
      expiry: "never",
      kind: request.token.followsOwner ? "account" : "choose",
      drafts,
      origin: drafts,
      unsure: false,
      scope: drafts[0]?.scope ?? null,
    };
  }
  if (directory.orgsLoading) return null;
  const gates = new Map(directory.places.map((place) => [place.scope, gateOn(viewCheckOf(place))]));
  const drafts = startDrafts(
    directory.places,
    null,
    (scope) => {
      const gate = gates.get(scope);
      return gate === undefined || gate.state === "checking" ? undefined : gate.allowed;
    },
    (scope) => !directory.unread.includes(scope),
  );
  if (drafts === undefined) return null;
  return {
    name: request._tag === "Pair" ? request.preview.name : "",
    expiry: "30",
    kind: "read",
    drafts,
    origin: drafts,
    unsure:
      directory.problem !== null || [...gates.values()].some(({ state }) => state === "failed"),
    scope: drafts[0]?.scope ?? null,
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

export const shownDraftsOf = (form: TokenForm, directory: GrantDirectory) =>
  form.drafts.map((draft) => shownOf(draft, permissionsOfRoleIn(directory)));

export const pickedDraftOf = (form: TokenForm, directory: GrantDirectory) => {
  const shown = shownDraftsOf(form, directory);
  return shown.find(({ scope }) => scope === form.scope) ?? shown[0] ?? null;
};

export const offeredOn = (scope: string): ReadonlyArray<Permission> => {
  const kind = PermissionScopes.kindOfScope(scope);
  return Permissions.PERMISSION_IDS.filter((id) => PermissionScopes.reaches(id, kind));
};

export const offerChecksOf = (
  request: TokenRequest,
  form: TokenForm,
  directory: GrantDirectory,
): ReadonlyArray<Access.Check> => {
  const picked = pickedDraftOf(form, directory);
  if (form.kind !== "choose" || picked === null) return [];
  const { scope } = picked;
  return [
    ...offeredOn(scope).map((permission) => tokenCheck(request, [{ scope, permission }])),
    ...rolesOn(directory, scope).map(({ id }) =>
      tokenCheck(request, grantsOfDrafts([filledWith(scope, id)])),
    ),
  ];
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
    return hint("Pick at least one permission.");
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

export const nodeReadGrant = { scope: NODE_SCOPE, permission: "node.read" } as const;
