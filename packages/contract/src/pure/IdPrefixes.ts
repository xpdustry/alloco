/** Entity ID prefixes (`unt_…`) and scope kinds (`unit:…`), panel-safe. */

export type Prefix =
  | "als"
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
  | "req"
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

/** What an `Access.Scope` names before its colon. */
export type ScopeKind = "org" | "project" | "unit";

/** The text before an ID's last `_`, unchecked: callers narrow it against their own tables. */
export const prefixOf = (id: string) => id.slice(0, id.lastIndexOf("_"));
