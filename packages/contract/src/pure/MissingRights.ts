/**
 * What a refusal names as missing, in the one wording the CLI, MCP and panel share. Each keeps
 * only its own advice: what to do about it, and where a token's owner adds it.
 * Zero imports so the panel can bundle this without the Effect runtime.
 */

/** `Access.MissingRight`, as the wire carries it. */
export type MissingRight =
  | {
      readonly kind: "level";
      readonly category: keyof typeof CATEGORIES;
      readonly level: "none" | "read" | "write" | "full";
      readonly scope: string;
    }
  | { readonly kind: "membership"; readonly scope: string }
  | { readonly kind: "person" };

const CATEGORIES = {
  console: "Console",
  power: "Power",
  data: "Data",
  config: "Config",
  network: "Network",
  access: "Access",
  node: "Node",
} as const;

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

/** One right: `Power write on server unt_k7m4t9`, `membership in project prj_x`. */
export const describe = (right: MissingRight): string => {
  switch (right.kind) {
    case "level":
      return `${CATEGORIES[right.category]} ${right.level} on ${placeOf(right.scope)}`;
    case "membership":
      return `membership in ${placeOf(right.scope)}`;
    case "person":
      return "a person signed in, not a token";
  }
};

/** Every right as one sentence: `Missing A, B and C.`; empty for none. */
export const sentence = (rights: ReadonlyArray<MissingRight>): string => {
  const named = rights.map(describe);
  const last = named.pop();
  if (last === undefined) return "";
  return `Missing ${named.length === 0 ? last : `${named.join(", ")} and ${last}`}.`;
};
