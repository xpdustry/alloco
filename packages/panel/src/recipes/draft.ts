/**
 * The YAML text is the draft shared by the form, validation, review and save. Text typed in the
 * YAML editor stays exactly as typed. A form edit changes the recipe's value and writes the whole
 * file again in one fixed style: the comment at the top stays, every other comment goes.
 */
import { RecipeLimits } from "@alloco/contract/pure";
import {
  Document,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  Lexer,
  parse,
  parseDocument,
  stringify,
  visit,
} from "yaml";
import type { Node } from "yaml";

export type Path = ReadonlyArray<string | number>;
export const keyOf = (path: Path) => path.join(".");

/** `inner` is `outer` or sits below it. */
export const holds = (outer: Path, inner: Path) =>
  outer.length <= inner.length && outer.every((part, index) => part === inner[index]);

export type Json = string | number | boolean | null | ReadonlyArray<Json> | { [key: string]: Json };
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
  /** The text's value: what the form shows and the review compares. Empty while it does not parse. */
  readonly root: Obj;
  readonly parseProblem: ParseProblem | null;
  /** Why only the YAML can show this text, such as aliases; null when the form can. */
  readonly yamlOnly: string | null;
}

const problemOf = (doc: ReturnType<typeof parseDocument>): ParseProblem | null => {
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

/** Text, a number the form can write back exactly, true, false, null, and lists and maps of them. */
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

/** Why the form would write this document back as something else; null when it would not. */
const formlessOf = (doc: ReturnType<typeof parseDocument>): string | null => {
  let reason: string | null = null;
  visit(doc, {
    Node: (_, node) => {
      if (isAlias(node) || node.anchor !== undefined) reason = ALIASES;
      else if (node.tag !== undefined) reason = TAGS;
      else return undefined;
      return visit.BREAK;
    },
    Pair: (_, pair) => {
      const { key } = pair;
      if (isScalar(key) && typeof key.value === "string" && key.value !== "<<") return undefined;
      reason = isScalar(key) && key.value === "<<" ? ALIASES : KEYS;
      return visit.BREAK;
    },
  });
  return reason;
};

export const draftOf = (text: string): Draft => {
  const doc = parseDocument(text, { uniqueKeys: true, prettyErrors: true });
  const parseProblem = problemOf(doc);
  if (parseProblem !== null) return { text, root: {}, parseProblem, yamlOnly: null };
  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: 100 });
  } catch {
    return { text, root: {}, parseProblem: null, yamlOnly: formlessOf(doc) ?? ALIASES };
  }
  // Only a map, or nothing at all, such as a file of comments: an explicit null is not a recipe.
  if (doc.contents !== null && !isMap(doc.contents))
    return { text, root: {}, parseProblem: null, yamlOnly: NOT_A_MAP };
  const formless = formlessOf(doc);
  if (!isPlain(value ?? null)) {
    // The review still compares it: as JSON, a date is its text and .inf is null. Cycles stay empty.
    let root: unknown = {};
    try {
      root = JSON.parse(JSON.stringify(value));
    } catch {
      root = {};
    }
    const yamlOnly = formless ?? NOT_PLAIN;
    return { text, root: isObj(root) ? root : {}, parseProblem: null, yamlOnly };
  }
  return { text, root: isObj(value) ? value : {}, parseProblem: null, yamlOnly: formless };
};

/** The text uses CRLF throughout: text typed into it keeps them. */
export const usesCrlf = (text: string) => text.includes("\r\n") && !/(?<!\r)\n/u.test(text);

// ---------------------------------------------------------------------------------------------
// Reads. The form shows plain values; anything unexpected is reported, never rewritten.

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

/** Every part above `path` is a map or a list the form can write into, or not there yet. */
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

/** A command as one line, quoted the way a shell reads it back: `argsOf(lineOf(args))` is `args`. */
export const lineOf = (args: ReadonlyArray<Json>) =>
  args
    .map(String)
    .map((arg) => (SAFE_ARG.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`))
    .join(" ");

/**
 * A shell word's parts: spaces between words, a single-quoted run, a double-quoted run, a character
 * after a backslash, plain characters, and anything left over, such as a final backslash.
 */
const WORD = /(\s+)|'([^']*)'?|"((?:\\[\s\S]|[^"\\])*)"?|\\([\s\S])|([^\s'"\\]+)|([\s\S])/gu;

/** A command line as a shell splits it: quotes keep spaces, a backslash keeps the next character. */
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

/** The form edits a command as one line only when that line gives back the same arguments. */
export const isLineCommand = (args: ReadonlyArray<Json>) =>
  args.every((arg) => typeof arg === "string" && !/[\n\r]/u.test(arg));

// ---------------------------------------------------------------------------------------------
// Edits, on plain values

export type Op =
  | {
      readonly op: "set";
      readonly path: Path;
      /** `undefined` removes the key, and maps it leaves empty above it unless `keep`. */
      readonly value: Json | undefined;
      readonly keep?: boolean;
    }
  | { readonly op: "push"; readonly path: Path; readonly value: Json }
  | { readonly op: "move"; readonly path: Path; readonly from: number; readonly to: number }
  | { readonly op: "rename"; readonly path: Path; readonly from: string; readonly to: string };

export const set = (path: Path, value: Json | undefined): Op => ({ op: "set", path, value });
/** `keep` leaves the maps and lists above it, even emptied. */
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

/** Same values, keys in the same order; -0 is not 0. */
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

/** A removal drops maps and lists it leaves empty, but never a list item or a variable. */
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
      // Taking out what is not there changes nothing: an empty map above it stays.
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

// ---------------------------------------------------------------------------------------------
// Writing a value as YAML

/**
 * One fixed style. Lines are never folded, so each value stays on one line or in one literal
 * block (`|`): a changed value changes only its own lines.
 */
const STYLE = {
  indent: 2,
  lineWidth: 0,
  minContentWidth: 0,
  blockQuote: "literal",
  // JSON's escapes: a double-quoted line never folds or ends in a stray backslash.
  doubleQuotedAsJSON: true,
} as const;
/** A map or list of one-line scalars goes on one line when it is at most this long. */
const SHORT = 80;

const oneLine = (node: unknown) =>
  isScalar(node) && !(typeof node.value === "string" && /[\r\n]/u.test(node.value));

/** Short maps and lists of one-line scalars, such as `user: { uid: 1000, gid: 1000 }`, flow. */
const flowShort = (node: unknown) => {
  if (!isMap<Node, Node>(node) && !isSeq<Node>(node)) return;
  const items: ReadonlyArray<unknown> = isMap<Node, Node>(node)
    ? node.items.map((pair) => pair.value)
    : node.items;
  if (items.length > 0 && items.every(oneLine)) {
    node.flow = true;
    node.flow = stringify(node, STYLE).length <= SHORT + 1;
  } else items.forEach(flowShort);
};

/**
 * A literal block (`|`) holds most text with line breaks as it is, but not all of it, such as text
 * that starts with a line of only spaces: that text goes in double quotes.
 */
const literalHolds = (text: string) => {
  try {
    return parse(new Document({ v: text }).toString(STYLE), { schema: "core" })?.v === text;
  } catch {
    return false;
  }
};

const quoteWhereNeeded = (node: unknown) => {
  if (!isScalar(node) || typeof node.value !== "string") return;
  const text = node.value;
  if (/[\r\n]/u.test(text) && (text.trim() === "" || !literalHolds(text)))
    node.type = "QUOTE_DOUBLE";
};

/** A directive, such as `%YAML 1.2`, or the `---` that starts the document. */
const PREAMBLE = /^(?:%.*|---[ \t]*(?:#.*)?)$/u;

/** The comment lines at the top of the text, before its first key. A `%YAML` or `---` goes. */
export const headerOf = (text: string) => {
  const comments: Array<string> = [];
  for (const line of text.replace(/^\uFEFF/u, "").split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#") || trimmed === "") comments.push(trimmed);
    else if (!PREAMBLE.test(line)) break;
  }
  return comments.join("\n").trim();
};

/** A recipe's value as YAML in the one style, under `header`'s comment lines. */
export const yamlOf = (value: Obj, header = "", crlf = false) => {
  const doc = new Document(value);
  visit(doc, {
    Scalar: (_, node) => quoteWhereNeeded(node),
  });
  if (isMap<Node, Node>(doc.contents)) doc.contents.items.forEach((pair) => flowShort(pair.value));
  const text = `${header === "" ? "" : `${header}\n`}${doc.toString(STYLE)}`;
  return crlf ? text.replaceAll("\n", "\r\n") : text;
};

/** Whether `text` holds more than `max` YAML tokens, lexing no further than that. */
const tooManyTokens = (text: string, max: number) => {
  let count = 0;
  for (const _ of new Lexer().lex(text)) {
    count += 1;
    if (count > max) return true;
  }
  return false;
};

/** Why the node would refuse to read `text`, by its size alone; null when it would read it. */
const oversizeOf = (text: string) =>
  new TextEncoder().encode(text).length > RecipeLimits.MAX_BYTES
    ? "Written out by the form, the recipe would be larger than 256 KiB, the most alloco reads."
    : tooManyTokens(text, RecipeLimits.MAX_TOKENS)
      ? `Written out by the form, the recipe would hold more than ${RecipeLimits.MAX_TOKENS.toLocaleString("en")} YAML tokens, the most alloco reads.`
      : null;

/** An edit the form did not apply, and why: the draft stays as it was. */
export interface Refusal {
  readonly refused: string;
}

export const isRefusal = (value: Draft | Refusal): value is Refusal => "refused" in value;

const refusal = (why: string): Refusal => ({
  refused: `${why} The change was not made: make it in the YAML editor.`,
});

/**
 * One form edit, applied to the value and written as the whole file again: the comment at the top
 * stays, others go. An edit that changes nothing, or that does not fit the value, gives back the
 * same draft. One whose YAML would not read back as the edited value, or that alloco would not
 * read, is refused.
 */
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

// ---------------------------------------------------------------------------------------------
// The parts of the format the form shows. Everything else is edited in the YAML and listed.

/** What the form shows: `true` for a whole part, `#` for each item of a list, `*` for any key. */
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

/** Paths in `value` that `cover` does not reach, topmost first. */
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

/** The form has a field for this path, or for a part holding it. */
export const isCovered = (path: Path) => {
  let cover: Cover | undefined = FORM;
  for (const part of path) {
    cover = cover === undefined ? undefined : inner(cover, part);
  }
  return cover !== undefined;
};

/** Parts of the file the form does not show: edit them in the YAML. Form edits keep their values. */
export const keptOf = (root: Obj): ReadonlyArray<Path> => uncovered(root, FORM, []);

// ---------------------------------------------------------------------------------------------
// What changed, in words, for the review before saving.

export interface Change {
  readonly path: Path;
  readonly before: Json | undefined;
  readonly after: Json | undefined;
}

/**
 * Field-level differences. Lists of scalars (a command, options) count as one value. A key added
 * or taken out is a change, even when what it holds is empty.
 */
export const changesOf = (
  before: Json | undefined,
  after: Json | undefined,
  path: Path = [],
): ReadonlyArray<Change> => {
  if (same(before, after)) return [];
  // An added or removed list or map lists its fields, as if the other side were empty; an empty
  // one, such as a variable with nothing set yet, is a change of its own.
  if (before === undefined && (isObj(after) || isList(after)) && !isEmpty(after))
    return changesOf(isList(after) ? [] : {}, after, path);
  if (after === undefined && (isObj(before) || isList(before)) && !isEmpty(before))
    return changesOf(before, isList(before) ? [] : {}, path).map((change) => ({
      ...change,
      after: undefined,
    }));
  if (isObj(before) && isObj(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    // Keys only written in another order are no change.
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
