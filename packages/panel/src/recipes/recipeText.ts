import { RecipeLimits } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Yaml from "yaml";

import { throughJson } from "../browser/jsonText.ts";

export const Path = Schema.Array(Schema.Union([Schema.String, Schema.Finite]));
export type Path = typeof Path.Type;
export const keyOf = (path: Path) => path.join(".");
export const holds = (outer: Path, inner: Path) =>
  outer.length <= inner.length && outer.every((part, index) => part === inner[index]);

export type Json = Schema.Json;
export type Obj = { readonly [key: string]: Json };

export const isList = (value: unknown): value is ReadonlyArray<Json> => Array.isArray(value);
export const isObj = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export interface ParseProblem {
  readonly line: number | null;
  readonly message: string;
}

export interface Draft {
  readonly text: string;
  readonly root: Obj;
  readonly parseProblem: ParseProblem | null;
  readonly yamlOnly: string | null;
}

const problemOf = (doc: ReturnType<typeof Yaml.parseDocument>): ParseProblem | null => {
  const [issue] = doc.errors;
  if (issue === undefined) return null;
  if (issue.code === "MULTIPLE_DOCS")
    return { line: null, message: "Use a single YAML document per recipe." };
  if (issue.code === "TAB_AS_INDENT")
    return { line: issue.linePos?.[0].line ?? null, message: "Indent with spaces, not tabs." };
  return {
    line: issue.linePos?.[0].line ?? null,
    message: issue.message.split("\n")[0]?.replace(/ at line \d+, column \d+:?$/u, ".") ?? "",
  };
};

const ALIASES =
  "This recipe repeats values with YAML aliases (*name) or merge keys (<<), so it opens as YAML. Write each value out where it is used to edit it in the form and save it.";
const KEYS =
  'A key here is not plain text, such as true, 1 or null written bare, or a list or map, so this recipe opens as YAML. Quote it, as in "true":, to edit it in the form.';
const NOT_A_MAP =
  "The form shows a recipe written as keys, such as name: and runtime:. Edit this one as YAML.";
const TAGS =
  "This recipe marks values with YAML tags, such as !!str or !!timestamp, so it opens as YAML. Take the tags out to edit it in the form.";
const NOT_PLAIN =
  "A value here is one only YAML can hold, such as a date, .inf or a number too large to keep exactly, so this recipe opens as YAML. Write it as text to edit it in the form.";
const isPlain = (value: unknown, seen = new Set<object>()): boolean => {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number")
    return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
  if (typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.every((item) => isPlain(item, seen));
    const proto: unknown = Object.getPrototypeOf(value);
    return (
      (proto === Object.prototype || proto === null) &&
      Object.values(value).every((item) => isPlain(item, seen))
    );
  } finally {
    seen.delete(value);
  }
};
const formlessOf = (doc: ReturnType<typeof Yaml.parseDocument>): string | null => {
  let reason: string | null = null;
  Yaml.visit(doc, {
    Node: (_, node) => {
      if (Yaml.isAlias(node) || node.anchor !== undefined) reason = ALIASES;
      else if (node.tag !== undefined) reason = TAGS;
      else return undefined;
      return Yaml.visit.BREAK;
    },
    Pair: (_, pair) => {
      const { key } = pair;
      if (Yaml.isScalar(key) && typeof key.value === "string" && key.value !== "<<")
        return undefined;
      reason = Yaml.isScalar(key) && key.value === "<<" ? ALIASES : KEYS;
      return Yaml.visit.BREAK;
    },
  });
  return reason;
};

const readDraft = (text: string): Draft => {
  const doc = Yaml.parseDocument(text, { uniqueKeys: true, prettyErrors: true });
  const parseProblem = problemOf(doc);
  if (parseProblem !== null) return { text, root: {}, parseProblem, yamlOnly: null };
  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: 100 });
  } catch {
    return { text, root: {}, parseProblem: null, yamlOnly: formlessOf(doc) ?? ALIASES };
  }
  if (doc.contents !== null && !Yaml.isMap(doc.contents))
    return { text, root: {}, parseProblem: null, yamlOnly: NOT_A_MAP };
  const formless = formlessOf(doc);
  if (!isPlain(value ?? null)) {
    const root = throughJson(value);
    const yamlOnly = formless ?? NOT_PLAIN;
    return { text, root: isObj(root) ? root : {}, parseProblem: null, yamlOnly };
  }
  return { text, root: isObj(value) ? value : {}, parseProblem: null, yamlOnly: formless };
};
let last: Draft | null = null;

export const draftOf = (text: string): Draft => {
  if (last?.text !== text) last = readDraft(text);
  return last;
};

export const usesCrlf = (text: string) => text.includes("\r\n") && !/(?<!\r)\n/u.test(text);

export const getIn = (root: Json | undefined, path: Path): Json | undefined => {
  let at: Json | undefined = root;
  for (const part of path) {
    at = isList(at) ? at[Number(part)] : isObj(at) ? at[String(part)] : undefined;
    if (at === undefined) return undefined;
  }
  return at;
};

export const textAt = (root: Json | undefined, path: Path) => {
  const value = getIn(root, path);
  return value === undefined || value === null || typeof value === "object" ? "" : String(value);
};

export const listAt = (root: Json | undefined, path: Path): ReadonlyArray<Json> => {
  const value = getIn(root, path);
  return isList(value) ? value : [];
};

export const mapAt = (root: Json | undefined, path: Path): Obj => {
  const value = getIn(root, path);
  return isObj(value) ? value : {};
};
export const fitsAt = (root: Json, path: Path) => {
  let at: Json | undefined = root;
  for (const part of path) {
    if (at === undefined || at === null) return true;
    if (typeof part === "number" ? !isList(at) : !isObj(at)) return false;
    at = getIn(at, [part]);
  }
  return true;
};

export const numberOrText = (text: string): number | string => {
  const trimmed = text.trim();
  return /^-?\d+$/u.test(trimmed) && Number.isSafeInteger(Number(trimmed)) ? Number(trimmed) : text;
};

const SAFE_ARG = /^[\w@%+=:,./-]+$/u;
export const lineOf = (args: ReadonlyArray<Json>) =>
  args
    .map(String)
    .map((arg) => (SAFE_ARG.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`))
    .join(" ");
const WORD = /(\s+)|'([^']*)'?|"((?:\\[\s\S]|[^"\\])*)"?|\\([\s\S])|([^\s'"\\]+)|([\s\S])/gu;
export const argsOf = (line: string): ReadonlyArray<string> => {
  const args: Array<string> = [];
  let current: string | null = null;
  for (const [, space, single, double, escaped, plain, rest] of line.matchAll(WORD)) {
    if (space !== undefined) {
      if (current !== null) args.push(current);
      current = null;
    } else {
      const part = single ?? double?.replaceAll(/\\(["\\])/gu, "$1") ?? escaped ?? plain ?? rest;
      current = `${current ?? ""}${part ?? ""}`;
    }
  }
  if (current !== null) args.push(current);
  return args;
};
export const isLineCommand = (args: ReadonlyArray<Json>) =>
  args.every((arg) => typeof arg === "string" && !/[\n\r]/u.test(arg));

/** `set` without a value removes the key, and the maps it leaves empty unless `keep`. */
export const Op = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("set"),
    path: Path,
    value: Schema.UndefinedOr(Schema.Json),
    keep: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ op: Schema.Literal("push"), path: Path, value: Schema.Json }),
  Schema.Struct({ op: Schema.Literal("move"), path: Path, from: Schema.Finite, to: Schema.Finite }),
  Schema.Struct({
    op: Schema.Literal("rename"),
    path: Path,
    from: Schema.String,
    to: Schema.String,
  }),
]);
export type Op = typeof Op.Type;

export const set = (path: Path, value: Json | undefined): Op => ({ op: "set", path, value });
export const remove = (path: Path, keep = false): Op => ({
  op: "set",
  path,
  value: undefined,
  keep,
});
export const push = (path: Path, value: Json): Op => ({ op: "push", path, value });
export const move = (path: Path, from: number, to: number): Op => ({ op: "move", path, from, to });
export const rename = (path: Path, from: string, to: string): Op => ({
  op: "rename",
  path,
  from,
  to,
});
const same = (a: Json | undefined, b: Json | undefined): boolean => {
  if (Object.is(a, b)) return true;
  if (isList(a))
    return isList(b) && a.length === b.length && a.every((item, i) => same(item, b[i]));
  if (!isObj(a) || !isObj(b)) return false;
  const keys = Object.keys(a);
  const others = Object.keys(b);
  return (
    keys.length === others.length &&
    keys.every((key, index) => key === others[index] && same(a[key], b[key]))
  );
};
const prunable = (path: Path) =>
  path.length > 0 &&
  typeof path.at(-1) !== "number" &&
  !(path.length === 2 && path[0] === "variables");

const FAIL = Symbol("fail");
type Planned = Json | undefined | typeof FAIL;

const updated = (
  at: Json | undefined,
  path: Path,
  update: (value: Json | undefined) => Planned,
): Planned => {
  const [head, ...rest] = path;
  if (head === undefined) return update(at);
  if (typeof head === "number") {
    if (!isList(at) || head >= at.length) return FAIL;
    const inner = updated(at[head], rest, update);
    if (inner === FAIL) return FAIL;
    return inner === undefined
      ? at.filter((_, index) => index !== head)
      : at.map((item, index) => (index === head ? inner : item));
  }
  if (at !== undefined && at !== null && !isObj(at)) return FAIL;
  const map: Obj = at ?? {};
  const inner = updated(Object.hasOwn(map, head) ? map[head] : undefined, rest, update);
  if (inner === FAIL) return FAIL;
  if (inner !== undefined) return { ...map, [head]: inner };
  if (!Object.hasOwn(map, head)) return at;
  return Object.fromEntries(Object.entries(map).filter(([key]) => key !== head));
};

const isEmpty = (value: Json | undefined) =>
  (isList(value) && value.length === 0) || (isObj(value) && Object.keys(value).length === 0);

const pruned = (root: Json, path: Path): Json => {
  let at = root;
  for (let depth = path.length - 1; depth > 0; depth -= 1) {
    const parent = path.slice(0, depth);
    if (!prunable(parent) || !isEmpty(getIn(at, parent))) break;
    const next = updated(at, parent, () => undefined);
    if (next === FAIL || next === undefined) break;
    at = next;
  }
  return at;
};

const applied = (root: Json, op: Op): Planned => {
  switch (op.op) {
    case "set": {
      if (op.value === undefined && getIn(root, op.path) === undefined) return root;
      const next = updated(root, op.path, () => op.value);
      return op.value === undefined && op.keep !== true && next !== FAIL && next !== undefined
        ? pruned(next, op.path)
        : next;
    }
    case "push":
      return updated(root, op.path, (at) =>
        at === undefined || at === null ? [op.value] : isList(at) ? [...at, op.value] : FAIL,
      );
    case "move":
      return updated(root, op.path, (at) => {
        if (!isList(at) || Math.abs(op.from - op.to) !== 1 || at[op.to] === undefined) return FAIL;
        const next = [...at];
        [next[op.from], next[op.to]] = [at[op.to] ?? null, at[op.from] ?? null];
        return next;
      });
    case "rename":
      return updated(root, op.path, (at) =>
        isObj(at) && Object.hasOwn(at, op.from) && !Object.hasOwn(at, op.to)
          ? Object.fromEntries(
              Object.entries(at).map(([key, value]) => [key === op.from ? op.to : key, value]),
            )
          : FAIL,
      );
  }
};
const STYLE = {
  indent: 2,
  lineWidth: 0,
  minContentWidth: 0,
  blockQuote: "literal",
  doubleQuotedAsJSON: true,
} as const;
const SHORT = 80;

const oneLine = (node: unknown) =>
  Yaml.isScalar(node) && !(typeof node.value === "string" && /[\r\n]/u.test(node.value));
const flowShort = (node: unknown) => {
  if (!Yaml.isMap<Yaml.Node, Yaml.Node>(node) && !Yaml.isSeq<Yaml.Node>(node)) return;
  const items: ReadonlyArray<unknown> = Yaml.isMap<Yaml.Node, Yaml.Node>(node)
    ? node.items.map((pair) => pair.value)
    : node.items;
  if (items.length > 0 && items.every(oneLine)) {
    node.flow = true;
    node.flow = Yaml.stringify(node, STYLE).length <= SHORT + 1;
  } else items.forEach(flowShort);
};
const literalHolds = (text: string) => {
  try {
    return (
      Yaml.parse(new Yaml.Document({ v: text }).toString(STYLE), { schema: "core" })?.v === text
    );
  } catch {
    return false;
  }
};

const quoteWhereNeeded = (node: unknown) => {
  if (!Yaml.isScalar(node) || typeof node.value !== "string") return;
  const text = node.value;
  if (/[\r\n]/u.test(text) && (text.trim() === "" || !literalHolds(text)))
    node.type = "QUOTE_DOUBLE";
};
const PREAMBLE = /^(?:%.*|---[ \t]*(?:#.*)?)$/u;
export const headerOf = (text: string) => {
  const comments: Array<string> = [];
  for (const line of text.replace(/^\uFEFF/u, "").split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#") || trimmed === "") comments.push(trimmed);
    else if (!PREAMBLE.test(line)) break;
  }
  return comments.join("\n").trim();
};
export const yamlOf = (value: Obj, header = "", crlf = false) => {
  const doc = new Yaml.Document(value);
  Yaml.visit(doc, {
    Scalar: (_, node) => quoteWhereNeeded(node),
  });
  if (Yaml.isMap<Yaml.Node, Yaml.Node>(doc.contents))
    doc.contents.items.forEach((pair) => flowShort(pair.value));
  const text = `${header === "" ? "" : `${header}\n`}${doc.toString(STYLE)}`;
  return crlf ? text.replaceAll("\n", "\r\n") : text;
};
const tooManyTokens = (text: string, max: number) => {
  let count = 0;
  for (const _ of new Yaml.Lexer().lex(text)) {
    count += 1;
    if (count > max) return true;
  }
  return false;
};
const oversizeOf = (text: string) =>
  new TextEncoder().encode(text).length > RecipeLimits.MAX_BYTES
    ? "Written out by the form, the recipe would be larger than 256 KiB, the most Alloco reads."
    : tooManyTokens(text, RecipeLimits.MAX_TOKENS)
      ? `Written out by the form, the recipe would hold more than ${RecipeLimits.MAX_TOKENS.toLocaleString("en")} YAML tokens, the most Alloco reads.`
      : null;
export interface Refusal {
  readonly refused: string;
}

export const isRefusal = (value: Draft | Refusal): value is Refusal => "refused" in value;

const refusal = (why: string): Refusal => ({
  refused: `${why} The change was not made: make it in the YAML editor.`,
});
export const edited = (draft: Draft, ops: ReadonlyArray<Op>): Draft | Refusal => {
  if (draft.parseProblem !== null || draft.yamlOnly !== null) return draft;
  let value: Json = draft.root;
  for (const op of ops) {
    const next = applied(value, op);
    if (next === FAIL || next === undefined) {
      return refusal("This part of the recipe does not have the shape the form edits.");
    }
    value = next;
  }
  if (same(value, draft.root) || !isObj(value)) return draft;
  let next: Draft;
  try {
    next = draftOf(yamlOf(value, headerOf(draft.text), usesCrlf(draft.text)));
  } catch {
    return refusal("The form could not write this change as YAML.");
  }
  if (next.parseProblem !== null || next.yamlOnly !== null || !same(next.root, value))
    return refusal("The form could not write this change as YAML that reads back the same.");
  const oversize = oversizeOf(next.text);
  return oversize === null ? next : refusal(oversize);
};
type Cover = true | { readonly [key: string]: Cover };

const STEP: Cover = {
  "#": {
    name: true,
    shell: { image: true, script: true },
    github_release: { repo: true, tag: true, assetPattern: true, dest: true, extract: true },
    steamcmd: { appId: true, beta: true, validate: true, installDir: true },
  },
};

const FORM: Cover = {
  slug: true,
  name: true,
  icon: true,
  description: true,
  notes: true,
  kind: true,
  architectures: true,
  runtime: {
    image: true,
    user: { uid: true, gid: true },
    cmd: true,
    workingDir: true,
    console: true,
    stopSignal: true,
    stopGraceSeconds: true,
  },
  limits: { cpuMillis: true, memoryMiB: true, pidsLimit: true },
  ports: {
    "#": { name: true, containerPort: true, protocol: true, exposure: true, http: true },
  },
  volumes: { "#": { name: true, target: true, sizeGiB: true } },
  variables: {
    "*": {
      description: true,
      type: true,
      default: true,
      required: true,
      secret: true,
      min: true,
      max: true,
      options: true,
      generate: { length: true },
    },
  },
  managedFiles: { "#": { target: true, content: true, executable: true } },
  install: STEP,
  readiness: {
    type: true,
    port: true,
    path: true,
    doneLine: true,
    timeoutSeconds: true,
    timeoutMs: true,
  },
};

const inner = (cover: Cover, part: string | number): Cover | undefined =>
  cover === true ? true : typeof part === "number" ? cover["#"] : (cover[part] ?? cover["*"]);
const uncovered = (value: Json | undefined, cover: Cover, path: Path): ReadonlyArray<Path> => {
  if (cover === true) return [];
  const entries: ReadonlyArray<readonly [string | number, Json]> = isList(value)
    ? value.map((item, index) => [index, item] as const)
    : isObj(value)
      ? Object.entries(value)
      : [];
  return entries.flatMap(([key, item]) => {
    const next = inner(cover, key);
    return next === undefined ? [[...path, key]] : uncovered(item, next, [...path, key]);
  });
};
export const isCovered = (path: Path) => {
  let cover: Cover | undefined = FORM;
  for (const part of path) {
    cover = cover === undefined ? undefined : inner(cover, part);
  }
  return cover !== undefined;
};
export const keptOf = (root: Obj): ReadonlyArray<Path> => uncovered(root, FORM, []);

export interface Change {
  readonly path: Path;
  readonly before: Json | undefined;
  readonly after: Json | undefined;
}
export const changesOf = (
  before: Json | undefined,
  after: Json | undefined,
  path: Path = [],
): ReadonlyArray<Change> => {
  if (same(before, after)) return [];
  if (before === undefined && (isObj(after) || isList(after)) && !isEmpty(after))
    return changesOf(isList(after) ? [] : {}, after, path);
  if (after === undefined && (isObj(before) || isList(before)) && !isEmpty(before))
    return changesOf(before, isList(before) ? [] : {}, path).map((change) => ({
      ...change,
      after: undefined,
    }));
  if (isObj(before) && isObj(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    return keys.flatMap((key) => changesOf(before[key], after[key], [...path, key]));
  }
  if (isList(before) && isList(after) && [...before, ...after].some(isObj)) {
    const length = Math.max(before.length, after.length);
    return Array.from({ length }, (_, index) =>
      changesOf(before[index], after[index], [...path, index]),
    ).flat();
  }
  return [{ path, before, after }];
};
