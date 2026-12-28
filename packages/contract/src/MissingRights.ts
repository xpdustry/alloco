/**
 * What a refusal names as missing, in the one wording the CLI, MCP and panel share, and what to do
 * about it where no link adds it. Each keeps only how it hands such a link on.
 * Imports only the catalog, so the panel can bundle this without the Effect runtime.
 */
import type { IdPrefixes } from "./Ids.ts";

type ScopeKind = IdPrefixes.ScopeKind;
import { labelOn, type PermissionId, permissionOf } from "./Permissions.ts";
import { kindOfScope } from "./PermissionScopes.ts";
import { fitsOneLink, type Scope } from "./TokenExtension.ts";

/** `Access.MissingRight`, as the wire carries it. */
export type MissingRight =
  | { readonly kind: "permission"; readonly permission: PermissionId; readonly scope: Scope }
  | { readonly kind: "membership"; readonly scope: Scope }
  | { readonly kind: "person" };

const PLACES: Readonly<Record<ScopeKind, string>> = {
  org: "organisation",
  project: "project",
  unit: "server",
};

/** `the node`, or a place by kind and ID: `server unt_k7m4t9`. */
const placeOf = (scope: Scope): string => {
  const kind = kindOfScope(scope);
  return kind === "node" ? "the node" : `${PLACES[kind]} ${scope.slice(kind.length + 1)}`;
};

const describeAt = (right: MissingRight, place: (scope: Scope) => string): string => {
  switch (right.kind) {
    case "permission":
      return `“${labelOn(right.permission, right.scope)}” on ${place(right.scope)}`;
    case "membership":
      return `membership in ${place(right.scope)}`;
    case "person":
      return "a person signed in, not a token";
  }
};

/**
 * One right as a terminal prints it, with the permission's ID: `“Edit settings”
 * (power.control) on server unt_k7m4t9`. The ID is what `--grant` and `--add` take.
 */
export const spell = (right: MissingRight): string =>
  right.kind === "permission"
    ? `“${labelOn(right.permission, right.scope)}” (${right.permission}) on ${placeOf(right.scope)}`
    : describe(right);

/**
 * One right: `“Edit settings” on server unt_k7m4t9`, `membership in project prj_x`. A
 * label is quoted: many hold a list of their own, which a sentence of them would run together.
 */
export const describe = (right: MissingRight): string => describeAt(right, placeOf);

const listed = (named: ReadonlyArray<string>): string =>
  named.length < 2 ? named.join("") : `${named.slice(0, -1).join(", ")} and ${named.at(-1)}`;

/** Every right as one sentence: `Missing A, B and C.`; empty for none. */
export const sentence = (rights: ReadonlyArray<MissingRight>): string =>
  rights.length === 0 ? "" : `Missing ${listed(rights.map(describe))}.`;

const kindPlaceOf = (scope: Scope): string => {
  const kind = kindOfScope(scope);
  return `the ${kind === "node" ? "node" : PLACES[kind]}`;
};

/** Every right without an ID, for the panel, where the place is on the screen: its kind is said once. */
const plainly = (rights: ReadonlyArray<MissingRight>): string =>
  listed(
    rights.map((right, index) => {
      const next = rights[index + 1];
      const isShared =
        right.kind === "permission" && next?.kind === "permission" && next.scope === right.scope;
      return isShared
        ? `“${labelOn(right.permission, right.scope)}”`
        : describeAt(right, kindPlaceOf);
    }),
  );

/** `sentence` for the panel. */
export const plain = (rights: ReadonlyArray<MissingRight>): string =>
  rights.length === 0 ? "" : `Missing ${plainly(rights)}.`;

/** What a person in the panel does about `rights`: `Ask an admin for “A” and “B” on the project.` */
export const request = (rights: ReadonlyArray<MissingRight>): string =>
  rights.some(({ kind }) => kind === "person")
    ? "Sign in as a person to do this."
    : rights.length === 0
      ? ""
      : `Ask an admin for ${plainly(rights)}.`;

const holderOf = (permission: PermissionId): string =>
  `someone who holds “${permissionOf(permission).label}”`;

/** Who gives a person what they lack: whoever manages members there, or access to the node. */
const whoGives = (rights: ReadonlyArray<MissingRight>): string => {
  const placed = rights.filter((right) => right.kind !== "person");
  const onNode = placed.some((right) => right.scope === "node");
  const inside = placed.some((right) => right.scope !== "node");
  const node = `${holderOf("node.access")} on the node`;
  const there = `${holderOf("members.manage")} there`;
  if (onNode && inside) return `${there}, and ${node},`;
  return onNode ? node : there;
};

/** Who was refused: a token, whose owner may add to it, or a person signed in. */
export type Caller = "token" | "person";

/** What to do about `rights` when the refusal does not include a link that adds them. Empty when `rights` is empty. */
export const advice = (rights: ReadonlyArray<MissingRight>, caller: Caller): string => {
  if (rights.length === 0) return "";
  // Only a token is ever refused for not being a person.
  if (rights.some((right) => right.kind === "person")) {
    return "Ask the token's owner to sign in and do this. Tokens cannot perform this action.";
  }
  if (caller === "person") return `Ask ${whoGives(rights)} to give them to you.`;
  if (!fitsOneLink(rights.flatMap((right) => (right.kind === "permission" ? [right] : [])))) {
    return `That is more than one approval link carries, whether or not the token's owner holds them. If possible, ask for fewer places or permissions in one call. If the owner holds them, they can also edit the token; if not, ask ${whoGives(rights)} to give them to the owner first.`;
  }
  return `No approval link can add these here. If the token's owner holds them, the owner can add them to the token on their Account page. If not, ask ${whoGives(rights)} to give them to the owner first.`;
};
