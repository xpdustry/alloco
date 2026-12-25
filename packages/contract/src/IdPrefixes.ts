/** Entity ID prefixes (`unt_…`) and scope kinds (`unit:…`), panel-safe. */

export type Prefix =
  | "alr"
  | "aud"
  | "bak"
  | "bld"
  | "bpl"
  | "dnr"
  | "dom"
  | "ins"
  | "int"
  | "inv"
  | "mem"
  | "mfl"
  | "op"
  | "org"
  | "per"
  | "prj"
  | "prt"
  | "rcp"
  | "rcv"
  | "rng"
  | "rol"
  | "run"
  | "sbk"
  | "scv"
  | "ses"
  | "shr"
  | "spc"
  | "tok"
  | "unt"
  | "upl"
  | "val"
  | "var"
  | "vol";

export const SCOPE_PREFIXES = {
  org: "org",
  project: "prj",
  unit: "unt",
} as const satisfies Readonly<Record<string, Prefix>>;

export type ScopeKind = keyof typeof SCOPE_PREFIXES;
export type ScopePrefix = (typeof SCOPE_PREFIXES)[ScopeKind];

export const isScopeKind = (kind: string): kind is ScopeKind => Object.hasOwn(SCOPE_PREFIXES, kind);

/** The text before an ID's last `_`, unchecked: callers narrow it against their own tables. */
export const prefixOf = (id: string) => id.slice(0, id.lastIndexOf("_"));
