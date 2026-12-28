import { Access, type Ids, PermissionScopes } from "@alloco/contract";
import * as Str from "effect/String";

import { NODE_HOME } from "./accessRoles.ts";

export const MAX_INVITE_SCOPES = 20;

const isPart = (scope: Access.Scope) => scope.startsWith("project:") || scope.startsWith("unit:");

export const inviteScopesOf = ({
  scope,
  additionalScopes = [],
}: Pick<Access.Invite, "scope" | "additionalScopes">): ReadonlyArray<Access.Scope> => [
  ...new Set([scope, ...additionalScopes]),
];

export const setInviteScope = (
  selected: ReadonlyArray<Access.Scope>,
  scope: Access.Scope,
  checked: boolean,
): ReadonlyArray<Access.Scope> => {
  if (!checked) return selected.filter((each) => each !== scope);
  if (!isPart(scope) || selected.includes(scope) || selected.length >= MAX_INVITE_SCOPES)
    return selected;
  return [...selected, scope];
};

export const invitePayloadOf = (
  scopes: ReadonlyArray<Access.Scope>,
  roleId: Ids.RoleId,
): typeof Access.InviteCreate.Type | null => {
  const [scope, ...additionalScopes] = new Set(scopes);
  if (scope === undefined) return null;
  if (additionalScopes.length === 0) return { scope, roleId };
  return [scope, ...additionalScopes].every(isPart) && additionalScopes.length < MAX_INVITE_SCOPES
    ? { scope, additionalScopes, roleId }
    : null;
};

export const inviteLinkOf = (origin: string, code: string) =>
  `${origin}/invite?code=${encodeURIComponent(code)}`;

const labelOf = (scope: Access.Scope, name: string | null) => {
  if (scope === NODE_HOME) return "every organisation and the node itself";
  if (scope.startsWith("org:")) return "the entire organisation";
  if (name !== null && Str.isNonEmpty(name)) return name;
  return scope.startsWith("project:") ? "a project" : "a server";
};

export const previewScopesOf = (invite: Access.InvitePreview) => {
  const { scope, scopeName, additionalScopes = [], additionalScopeNames = [] } = invite;
  const named = [
    { scope, name: scopeName },
    ...additionalScopes.map((each, index) => ({
      scope: each,
      name: additionalScopeNames[index] ?? null,
    })),
  ];
  return named
    .filter((each, index) => named.findIndex((other) => other.scope === each.scope) === index)
    .map((each) => ({
      scope: each.scope,
      kind: PermissionScopes.kindOfScope(each.scope),
      label: labelOf(each.scope, each.name),
    }));
};
