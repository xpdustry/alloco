/**
 * The link a token's owner opens to add grants to it:
 * `/account/tokens/<tokenId>?add=<permission>[:<id>]&...&reason=<text>`.
 *
 * The link carries the whole ask and nothing else does: nothing is stored when it is made, and
 * nothing is granted until the owner, signed in, confirms it on that page. `<id>` is the
 * organisation, project or server the permission is asked on; left out, it is asked on the whole
 * node.
 */
import { SUFFIX_PATTERN } from "./IdSuffix.ts";
import { isPermissionId, NODE_ONLY, type PermissionId } from "./Permissions.ts";

export const NODE_SCOPE = "node";

/** Where a permission is asked: `node`, `org:<id>`, `project:<id>` or `unit:<id>`. */
export type Scope = typeof NODE_SCOPE | `${"org" | "project" | "unit"}:${string}`;

export interface Addition {
  readonly permission: PermissionId;
  readonly scope: Scope;
}

export interface Extension {
  readonly tokenId: string;
  readonly add: ReadonlyArray<Addition>;
  readonly reason: string | null;
}

export const MAX_REASON_LENGTH = 200;
/**
 * A role's worth on one place, the whole catalog, with room beside it: a level was one addition, a
 * role is up to every permission. More is too much for one page to ask its reader to weigh.
 */
export const MAX_ADDITIONS = 64;

const PATH_PREFIX = "/account/tokens/";

const TOKEN_ID = new RegExp(`^tok_${SUFFIX_PATTERN}$`, "u");

const SCOPE_KINDS = { org: "org", prj: "project", unt: "unit" } as const;
const SCOPED_ID = new RegExp(`^(org|prj|unt)_${SUFFIX_PATTERN}$`, "u");
const SCOPE = new RegExp(`^(?:org:org|project:prj|unit:unt)_${SUFFIX_PATTERN}$`, "u");

const isPrefix = (value: string): value is keyof typeof SCOPE_KINDS => value in SCOPE_KINDS;

export const isTokenId = (value: string): boolean => TOKEN_ID.test(value);

export const isScope = (value: string): value is Scope => value === NODE_SCOPE || SCOPE.test(value);

/** Unicode's control and format characters, its line and paragraph separators, and lone surrogates. */
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu;

/** `text` as one printable line of at most `MAX_REASON_LENGTH` characters; `null` when nothing is left. */
export const cleanReason = (text: string): string | null => {
  const line = text.replace(UNPRINTABLE, " ").replace(/\s+/gu, " ").trim();
  const cut = Array.from(line).slice(0, MAX_REASON_LENGTH).join("").trim();
  return cut === "" ? null : cut;
};

/** A permission of the node is the node's own: it is asked on `node` and nowhere else. */
const placed = (addition: Addition): boolean =>
  isScope(addition.scope) && (!NODE_ONLY.has(addition.permission) || addition.scope === NODE_SCOPE);

const idOf = (scope: Scope): string | undefined =>
  scope === NODE_SCOPE ? undefined : scope.slice(scope.indexOf(":") + 1);

/** `<permission>[:<id>]`, as `--add` and the `add` query parameter spell one addition. */
export const formatAddition = ({ permission, scope }: Addition): string => {
  const id = idOf(scope);
  return id === undefined ? permission : `${permission}:${id}`;
};

/** Reads `<permission>[:<id>]`; `undefined` for anything else. */
export const parseAddition = (text: string): Addition | undefined => {
  const [permission, id, ...rest] = text.split(":");
  if (permission === undefined || rest.length > 0 || !isPermissionId(permission)) {
    return undefined;
  }
  if (id === undefined) return { permission, scope: NODE_SCOPE };
  const prefix = id.slice(0, 3);
  if (!SCOPED_ID.test(id) || !isPrefix(prefix)) return undefined;
  const addition: Addition = { permission, scope: `${SCOPE_KINDS[prefix]}:${id}` };
  return placed(addition) ? addition : undefined;
};

/** Each permission once on each place, in the order first asked. */
const distinct = (additions: ReadonlyArray<Addition>): ReadonlyArray<Addition> => {
  const kept = new Map<string, Addition>();
  for (const addition of additions) kept.set(formatAddition(addition), addition);
  return [...kept.values()];
};

/**
 * The link for `extension`, or `undefined` when it is no valid ask: a malformed token id, no
 * addition or too many, or one misplaced. Relative, or absolute under `origin` when given.
 */
export const build = (extension: Extension, origin?: string): string | undefined => {
  const add = distinct(extension.add);
  if (!isTokenId(extension.tokenId) || add.length === 0 || add.length > MAX_ADDITIONS) {
    return undefined;
  }
  if (!add.every(placed)) return undefined;
  const query = new URLSearchParams();
  for (const addition of add) query.append("add", formatAddition(addition));
  const reason = extension.reason === null ? null : cleanReason(extension.reason);
  if (reason !== null) query.set("reason", reason);
  const path = `${PATH_PREFIX}${extension.tokenId}?${query.toString()}`;
  return origin === undefined ? path : `${origin.replace(/\/+$/u, "")}${path}`;
};

/**
 * Reads the link's path and query back; `undefined` unless every part of it is valid. A link is
 * taken whole or not at all, so its reader is never shown less than was asked.
 */
export const parse = (pathname: string, search: string): Extension | undefined => {
  if (!pathname.startsWith(PATH_PREFIX)) return undefined;
  const tokenId = pathname.slice(PATH_PREFIX.length).replace(/\/+$/u, "");
  if (!isTokenId(tokenId)) return undefined;
  const query = new URLSearchParams(search);
  const asked = query.getAll("add");
  if (asked.length === 0 || asked.length > MAX_ADDITIONS) return undefined;
  const add: Array<Addition> = [];
  for (const text of asked) {
    const addition = parseAddition(text);
    if (addition === undefined) return undefined;
    add.push(addition);
  }
  const reason = query.get("reason");
  return { tokenId, add: distinct(add), reason: reason === null ? null : cleanReason(reason) };
};
