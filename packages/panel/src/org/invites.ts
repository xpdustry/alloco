import { ALLOWED, CHECKING, deniedBecause, type Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { NODE_HOME } from "./roles.ts";

/** One primary scope plus at most 19 additional scopes (20 total). */
export const MAX_ADDITIONAL_SCOPES = 19;
export const MAX_INVITE_SCOPES = 1 + MAX_ADDITIONAL_SCOPES;

const isMultiSelectableScope = (scope: string) =>
  scope.startsWith("project:") || scope.startsWith("unit:");

const dedupe = (scopes: ReadonlyArray<string>) => [...new Set(scopes.filter(Boolean))];

/** All distinct scopes an invite grants, primary scope first. */
export const inviteScopesOf = (
  invite: Pick<Schemas["Invite"], "scope" | "additionalScopes">,
): ReadonlyArray<string> => dedupe([invite.scope, ...(invite.additionalScopes ?? [])]);

export const inviteCoversScope = (
  invite: Pick<Schemas["Invite"], "scope" | "additionalScopes">,
  scope: string,
) => inviteScopesOf(invite).includes(scope);

/**
 * Adds or removes one project/server scope without exceeding the 20-scope cap or allowing
 * org/node scopes into a multi-scope selection.
 */
export const setInviteScope = (
  selected: ReadonlyArray<string>,
  scope: string,
  checked: boolean,
): ReadonlyArray<string> => {
  if (!isMultiSelectableScope(scope)) return selected;
  const present = selected.includes(scope);
  if (!checked) return present ? selected.filter((each) => each !== scope) : selected;
  if (present || selected.length >= MAX_INVITE_SCOPES) return selected;
  return [...selected, scope];
};

export const toggleInviteScope = (
  selected: ReadonlyArray<string>,
  scope: string,
): ReadonlyArray<string> => setInviteScope(selected, scope, !selected.includes(scope));

/**
 * Builds the `POST /v1/invites` body. Omits `additionalScopes` for single-scope invites to
 * preserve the single-scope wire shape, and rejects invalid combinations (empty, >20, or
 * standalone org/node mixed with extras).
 */
export const buildInvitePayload = (
  scopes: ReadonlyArray<string>,
  roleId: string,
): Schemas["InviteCreate"] | null => {
  const unique = dedupe(scopes);
  const [primary, ...extras] = unique;
  if (primary === undefined) return null;
  if (extras.length === 0) return { scope: primary, roleId };
  if (extras.length > MAX_ADDITIONAL_SCOPES) return null;
  if (unique.some((scope) => !isMultiSelectableScope(scope))) return null;
  return { scope: primary, additionalScopes: extras, roleId };
};

/** Broadest scope kind represented by `scopes`, for role summaries and permission details. */
export const previewScopeKindOf = (scopes: ReadonlyArray<string>, fallback: string): string => {
  const node = scopes.find((scope) => scope === NODE_HOME);
  if (node !== undefined) return node;
  const org = scopes.find((scope) => scope.startsWith("org:"));
  if (org !== undefined) return org;
  const project = scopes.find((scope) => scope.startsWith("project:"));
  if (project !== undefined) return project;
  const unit = scopes.find((scope) => scope.startsWith("unit:"));
  return unit ?? fallback;
};

const formatDeniedScopes = (labels: ReadonlyArray<string>) => {
  if (labels.length === 0) return "";
  if (labels.length === 1) return labels[0] ?? "";
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels[0]}, ${labels[1]} and ${labels.length - 2} more`;
};

/**
 * Combines per-scope `invite.create` checks for a multi-scope invite.
 * Priority: failed (retryable) > denied (naming blocked scopes when multiple) > checking > allowed.
 */
export const combineInviteGates = (
  gates: ReadonlyArray<Capability>,
  labels?: ReadonlyArray<string>,
): Capability => {
  if (gates.length === 0) return ALLOWED;
  const failed = gates.filter((gate) => gate.state === "failed");
  const firstFailed = failed[0];
  if (firstFailed !== undefined) {
    return {
      state: "failed",
      allowed: false,
      reason: firstFailed.reason,
      error: firstFailed.error,
      retry: () => {
        for (const gate of failed) gate.retry();
      },
    };
  }
  const deniedIndices: number[] = [];
  for (let index = 0; index < gates.length; index += 1) {
    if (gates[index]?.state === "denied") deniedIndices.push(index);
  }
  const firstDeniedIndex = deniedIndices[0];
  if (firstDeniedIndex !== undefined) {
    const firstDenied = gates[firstDeniedIndex];
    if (firstDenied === undefined) return ALLOWED;
    if (gates.length === 1 || labels === undefined) return firstDenied;
    const deniedLabels = deniedIndices
      .map((index) => labels[index])
      .filter((label): label is string => label !== undefined && label !== "");
    if (deniedLabels.length === 0) return firstDenied;
    return deniedBecause(`${formatDeniedScopes(deniedLabels)}: ${firstDenied.reason}`);
  }
  return gates.some((gate) => gate.state === "checking") ? CHECKING : ALLOWED;
};

export interface PreviewScope {
  readonly scope: string;
  readonly kind: "node" | "org" | "project" | "unit";
  readonly label: string;
}

const previewKindOf = (scope: string): PreviewScope["kind"] => {
  if (scope === NODE_HOME) return "node";
  if (scope.startsWith("org:")) return "org";
  return scope.startsWith("project:") ? "project" : "unit";
};

const previewLabelOf = (scope: string, name: string | null) => {
  if (scope === NODE_HOME) return "every organisation and the node itself";
  if (scope.startsWith("org:")) return "the entire organisation";
  if (name !== null && name !== "") return name;
  return scope.startsWith("project:") ? "a project" : "a server";
};

/**
 * Resolves all scopes from an `InvitePreview`, aligning `additionalScopeNames[i]` with
 * `additionalScopes[i]`.
 */
export const previewScopesOf = (
  invite: Pick<
    Schemas["InvitePreview"],
    "scope" | "scopeName" | "additionalScopes" | "additionalScopeNames"
  >,
): ReadonlyArray<PreviewScope> => {
  const seen = new Set<string>([invite.scope]);
  const entries: PreviewScope[] = [
    {
      scope: invite.scope,
      kind: previewKindOf(invite.scope),
      label: previewLabelOf(invite.scope, invite.scopeName),
    },
  ];
  const extras = invite.additionalScopes ?? [];
  const extraNames = invite.additionalScopeNames ?? [];
  for (let index = 0; index < extras.length; index += 1) {
    const scope = extras[index];
    if (scope === undefined || seen.has(scope)) continue;
    seen.add(scope);
    entries.push({
      scope,
      kind: previewKindOf(scope),
      label: previewLabelOf(scope, extraNames[index] ?? null),
    });
  }
  return entries;
};
