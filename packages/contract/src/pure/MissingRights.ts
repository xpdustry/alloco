/**
 * What a refusal names as missing, in the one wording the CLI, MCP and panel share. Each keeps
 * only its own advice: what to do about it, and where a token's owner adds it.
 * Imports only the catalog, so the panel can bundle this without the Effect runtime.
 */
import { labelOn, type PermissionId } from "./Permissions.ts";

/** `Access.MissingRight`, as the wire carries it. */
export type MissingRight =
  | { readonly kind: "permission"; readonly permission: PermissionId; readonly scope: string }
  | { readonly kind: "membership"; readonly scope: string }
  | { readonly kind: "person" };

const PLACES: Readonly<Record<string, string>> = {
  org: "organisation",
  project: "project",
  unit: "server",
};

/** `the node`, or a place by kind and ID: `server unt_k7m4t9`. */
const placeOf = (scope: string): string => {
  if (scope === "node") return "the node";
  const at = scope.indexOf(":");
  const kind = PLACES[scope.slice(0, at)];
  return at === -1 || kind === undefined ? scope : `${kind} ${scope.slice(at + 1)}`;
};

/**
 * One right: `“Start, stop and restart” on server unt_k7m4t9`, `membership in project prj_x`. A
 * label is quoted: many hold a list of their own, which a sentence of them would run together.
 */
export const describe = (right: MissingRight): string => {
  switch (right.kind) {
    case "permission":
      return `“${labelOn(right.permission, right.scope)}” on ${placeOf(right.scope)}`;
    case "membership":
      return `membership in ${placeOf(right.scope)}`;
    case "person":
      return "a person signed in, not a token";
  }
};

/**
 * One right as a terminal prints it, with the permission's ID: `“Start, stop and restart”
 * (power.control) on server unt_k7m4t9`. The ID is what `--grant` and `--add` take.
 */
export const spell = (right: MissingRight): string =>
  right.kind === "permission"
    ? `“${labelOn(right.permission, right.scope)}” (${right.permission}) on ${placeOf(right.scope)}`
    : describe(right);

/** Every right as one sentence: `Missing A, B and C.`; empty for none. */
export const sentence = (rights: ReadonlyArray<MissingRight>): string => {
  const named = rights.map(describe);
  const last = named.pop();
  if (last === undefined) return "";
  return `Missing ${named.length === 0 ? last : `${named.join(", ")} and ${last}`}.`;
};
