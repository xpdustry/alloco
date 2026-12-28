/**
 * The link a token's owner opens to add grants to it:
 * `/account/tokens/<tokenId>?add=<permission>[:<id>]&...&reason=<text>`.
 *
 * The link carries the whole ask and nothing else does: nothing is stored when it is made, and
 * nothing is granted until the owner, signed in, confirms it on that page. `<id>` is the
 * organisation, project or server the permission is asked on; left out, it is asked on the whole
 * node.
 */
import { IdPrefixes, IdSuffix } from "./Ids.ts";

const { prefixOf, SCOPE_PREFIXES } = IdPrefixes;
type ScopeKind = IdPrefixes.ScopeKind;
type ScopePrefix = IdPrefixes.ScopePrefix;
const { SUFFIX_PATTERN } = IdSuffix;
import { isPermissionId, permissionOf, type PermissionId, type Reach } from "./Permissions.ts";
import { kindOfScope, reaches } from "./PermissionScopes.ts";

export const NODE_SCOPE = "node";

/** Where a permission is asked: `node`, `org:<id>`, `project:<id>` or `unit:<id>`. */
export type Scope = typeof NODE_SCOPE | `${ScopeKind}:${string}`;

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

/**
 * Whether one link carries `asked`: each permission counted once on each place, as the link lists
 * them. A refusal counts missing permissions the same way to explain why it does not include a link.
 */
export const fitsOneLink = (
  asked: ReadonlyArray<{ readonly permission: string; readonly scope: string }>,
): boolean =>
  new Set(asked.map(({ permission, scope }) => `${permission}@${scope}`)).size <= MAX_ADDITIONS;

const PATH_PREFIX = "/account/tokens/";

const TOKEN_ID = new RegExp(`^tok_${SUFFIX_PATTERN}$`, "u");

const SCOPE_KINDS: {
  readonly [K in ScopeKind as (typeof SCOPE_PREFIXES)[K]]: K;
} = { org: "org", prj: "project", unt: "unit" };
const SCOPED_ID = new RegExp(
  `^(?:${Object.values(SCOPE_PREFIXES).join("|")})_${SUFFIX_PATTERN}$`,
  "u",
);
const SCOPE = new RegExp(
  `^(?:${Object.entries(SCOPE_PREFIXES)
    .map(([kind, prefix]) => `${kind}:${prefix}`)
    .join("|")})_${SUFFIX_PATTERN}$`,
  "u",
);

const isPrefix = (value: string): value is ScopePrefix => Object.hasOwn(SCOPE_KINDS, value);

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

/**
 * A permission is asked where it does something: on its reach or above. One of the node is asked
 * on `node` and nowhere else, and creating servers on a project or above, never on one server.
 */
const placed = (addition: Addition): boolean =>
  isScope(addition.scope) && reaches(addition.permission, kindOfScope(addition.scope));

const idOf = (scope: Scope): string | undefined =>
  scope === NODE_SCOPE ? undefined : scope.slice(scope.indexOf(":") + 1);

/** `<permission>[:<id>]`, as `--add` and the `add` query parameter spell one addition. */
export const formatAddition = ({ permission, scope }: Addition): string => {
  const id = idOf(scope);
  return id === undefined ? permission : `${permission}:${id}`;
};

/** `<permission>[:<id>]` as it is spelled, wherever it lands. */
const spelled = (text: string): Addition | undefined => {
  const [permission, id, ...rest] = text.split(":");
  if (permission === undefined || rest.length > 0 || !isPermissionId(permission)) {
    return undefined;
  }
  if (id === undefined) return { permission, scope: NODE_SCOPE };
  const prefix = prefixOf(id);
  if (!SCOPED_ID.test(id) || !isPrefix(prefix)) return undefined;
  return { permission, scope: `${SCOPE_KINDS[prefix]}:${id}` };
};

/** Reads `<permission>[:<id>]`; `undefined` for anything else, and for one asked where it does nothing. */
export const parseAddition = (text: string): Addition | undefined => {
  const addition = spelled(text);
  return addition !== undefined && placed(addition) ? addition : undefined;
};

const ASKED_ON: Readonly<Record<Reach, string>> = {
  node: "the whole node, with no ID",
  org: "an organisation (org_...) or the whole node",
  project: "a project (prj_...), its organisation or the whole node",
  unit: "a server, its project, its organisation or the whole node",
};

const KINDS: Readonly<Record<Reach, string>> = {
  node: "the node",
  org: "an organisation",
  project: "a project",
  unit: "a server",
};

/**
 * Why a well-spelled `<permission>[:<id>]` is refused: it is asked where it does nothing.
 * `undefined` for one that reads, and for one that is not spelled right.
 */
export const misplaced = (text: string): string | undefined => {
  const addition = spelled(text);
  if (addition === undefined || placed(addition)) return undefined;
  const { id, reach } = permissionOf(addition.permission);
  return `${id} does nothing on ${KINDS[kindOfScope(addition.scope)]}: ask for it on ${ASKED_ON[reach]}`;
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
  if (!isTokenId(extension.tokenId) || add.length === 0 || !fitsOneLink(add)) {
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
  // A bound on what is read, not on what is granted (`fitsOneLink`): a link `build` made never
  // repeats a grant, so more parameters than it carries were not made by it.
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
