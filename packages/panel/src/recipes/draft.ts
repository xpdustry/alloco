/**
 * A recipe draft is its text: the form, the review, the checks and saving all read that one text.
 * A form edit changes the text only where the YAML node it edits sits, keeping indentation,
 * quotes, comments and line endings. The result is parsed again and taken only when it holds
 * exactly the value the edit meant; otherwise nothing changes and the part is edited as YAML.
 */
import { isMap, isNode, isScalar, isSeq, parseDocument, stringify, visit } from "yaml";
import type { Document, Node, Pair, YAMLMap, YAMLSeq } from "yaml";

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
  /** The text's document; null while it does not parse. */
  readonly doc: Document.Parsed | null;
  /** The text's value: what the form shows and the review compares. Empty while it does not parse. */
  readonly root: Obj;
  readonly parseProblem: ParseProblem | null;
  /** Why only the YAML can show this text, such as aliases; null when the form can. */
  readonly yamlOnly: string | null;
}

const problemOf = (doc: Document.Parsed): ParseProblem | null => {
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
  "This recipe repeats values with YAML aliases (*name), so it opens as YAML. Write each value out where it is used to edit it in the form and save it.";
const NOT_A_MAP =
  "The form shows a recipe written as keys, such as name: and runtime:. Edit this one as YAML.";

const aliased = (doc: Document.Parsed) => {
  let found = false;
  visit(doc, {
    Alias: () => {
      found = true;
      return visit.BREAK;
    },
  });
  return found;
};

export const draftOf = (text: string): Draft => {
  const doc = parseDocument(text, { uniqueKeys: true, prettyErrors: true });
  const parseProblem = problemOf(doc);
  if (parseProblem !== null) return { text, doc: null, root: {}, parseProblem, yamlOnly: null };
  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: 100 });
  } catch {
    value = null;
  }
  const root = isObj(value) ? value : {};
  const yamlOnly = aliased(doc)
    ? ALIASES
    : value === null || value === undefined || isObj(value)
      ? null
      : NOT_A_MAP;
  return { text, doc, root, parseProblem: null, yamlOnly };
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
// Edits

/** `flow` writes a new map or list on one line; `items` writes a new list's items so. */
type Layout = "flow" | "items" | undefined;

export type Op =
  | {
      readonly op: "set";
      readonly path: Path;
      /** `undefined` removes the key, and maps it leaves empty above it unless `keep`. */
      readonly value: Json | undefined;
      readonly layout?: Layout;
      readonly keep?: boolean;
    }
  | { readonly op: "push"; readonly path: Path; readonly value: Json; readonly flow: boolean }
  | { readonly op: "move"; readonly path: Path; readonly from: number; readonly to: number }
  | { readonly op: "rename"; readonly path: Path; readonly from: string; readonly to: string };

export const set = (path: Path, value: Json | undefined, layout?: Layout): Op => ({
  op: "set",
  path,
  value,
  layout,
});
/** `keep` leaves the maps and lists above it, even emptied. */
export const remove = (path: Path, keep = false): Op => ({
  op: "set",
  path,
  value: undefined,
  keep,
});
export const push = (path: Path, value: Json, flow = false): Op => ({
  op: "push",
  path,
  value,
  flow,
});
export const move = (path: Path, from: number, to: number): Op => ({ op: "move", path, from, to });
export const rename = (path: Path, from: string, to: string): Op => ({
  op: "rename",
  path,
  from,
  to,
});

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A removal drops maps and lists it leaves empty, but never a list item or a variable. */
const prunable = (path: Path) =>
  path.length > 0 &&
  typeof path.at(-1) !== "number" &&
  !(path.length === 2 && path[0] === "variables");

// The value an edit means, worked out on plain values.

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

const planned = (root: Json, op: Op): Planned => {
  switch (op.op) {
    case "set": {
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

// Where a value sits in the text.

interface Spot {
  readonly node: Node;
  readonly pair: Pair<Node, Node> | null;
  readonly parent: YAMLMap<Node, Node> | YAMLSeq<Node> | null;
  readonly index: number;
}

const keyText = (key: unknown) => (isScalar(key) ? String(key.value) : String(key));

const spotOf = (doc: Document.Parsed, path: Path): Spot | null => {
  if (!isNode(doc.contents)) return null;
  let spot: Spot = { node: doc.contents, pair: null, parent: null, index: 0 };
  for (const part of path) {
    const parent = spot.node;
    if (isMap<Node, Node>(parent) && typeof part === "string") {
      const index = parent.items.findIndex((pair) => keyText(pair.key) === part);
      const pair = parent.items[index];
      if (pair === undefined || !isNode(pair.value)) return null;
      spot = { node: pair.value, pair, parent, index };
    } else if (isSeq<Node>(parent) && typeof part === "number") {
      const item = parent.items[part];
      if (!isNode(item)) return null;
      spot = { node: item, pair: null, parent, index: part };
    } else return null;
  }
  return spot;
};

type Range = readonly [number, number, number];
const rangeOf = (node: Node): Range => node.range ?? [0, 0, 0];

const lineStart = (text: string, at: number) => text.lastIndexOf("\n", at - 1) + 1;
const lineAfter = (text: string, at: number) => {
  const end = text.indexOf("\n", at);
  return end === -1 ? text.length : end + 1;
};
const columnOf = (text: string, at: number) => at - lineStart(text, at);
/** Where the lines a node takes end: after its trailing comment and line break. */
const endOf = (text: string, node: Node) => {
  const end = rangeOf(node)[2];
  return end === 0 || text[end - 1] === "\n" ? end : lineAfter(text, end);
};
const eolOf = (text: string) => (text.includes("\r\n") ? "\r\n" : "\n");

const spliced = (text: string, from: number, to: number, insert: string) =>
  `${text.slice(0, from)}${insert}${text.slice(to)}`;

/** Inserts lines ending in `eol` at `at`, keeping a file that had no final line break without one. */
const insertedLines = (text: string, at: number, lines: string, eol: string) =>
  at === text.length && text.length > 0 && !text.endsWith("\n")
    ? spliced(text, at, at, `${eol}${lines.slice(0, -eol.length)}`)
    : spliced(text, at, at, lines);

/** Where a line's content ends: before its line break. */
const lineEndOf = (text: string, at: number) => {
  const end = text.indexOf("\n", at);
  if (end === -1) return text.length;
  return text[end - 1] === "\r" ? end - 1 : end;
};

// Comments. The parsed document keeps none with a place, so they are found between scalars: a `#`
// at a line's start or after a space, outside every scalar. Each belongs to something: a comment
// after a value on its line to that value, any other to what comes next.

interface Span {
  readonly path: Path;
  readonly start: number;
  readonly end: number;
  /** A block list: it starts at its first dash, before what a comment above that is about. */
  readonly block: boolean;
}

interface Comment {
  readonly at: number;
  readonly text: string;
  /** What it belongs to; null at the end of the file. */
  readonly owner: Path | null;
}

const commentsByDoc = new WeakMap<Document.Parsed, ReadonlyArray<Comment>>();

const spansOf = (text: string, doc: Document.Parsed) => {
  const spans: Array<Span> = [];
  const scalars: Array<readonly [number, number]> = [];
  const walk = (node: unknown, path: Path) => {
    if (!isNode(node)) return;
    const [start, end] = rangeOf(node);
    spans.push({ path, start, end, block: isSeq(node) && node.flow !== true });
    // A block's header line, `|- # comment`, is not its text.
    if (isScalar(node)) scalars.push([isBlockScalar(node) ? lineAfter(text, start) : start, end]);
    if (isMap<Node, Node>(node))
      for (const pair of node.items) {
        const at = [...path, keyText(pair.key)];
        if (isNode(pair.key)) {
          const [keyStart, keyEnd] = rangeOf(pair.key);
          spans.push({ path: at, start: keyStart, end: keyEnd, block: false });
          scalars.push([keyStart, keyEnd]);
        }
        walk(pair.value, at);
      }
    if (isSeq(node)) node.items.forEach((item, index) => walk(item, [...path, index]));
  };
  walk(doc.contents, []);
  return { spans, scalars: scalars.toSorted((a, b) => a[0] - b[0]) };
};

const inScalar = (scalars: ReadonlyArray<readonly [number, number]>, at: number) => {
  let low = 0;
  let high = scalars.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const [start, end] = scalars[middle] ?? [0, 0];
    if (at < start) high = middle - 1;
    else if (at >= end) low = middle + 1;
    else return true;
  }
  return false;
};

/**
 * After a value on its line: that value, the last to end there. Else what starts next: a list
 * item over its first key, so a comment above a step stays the step's.
 */
const ownerOf = (text: string, spans: ReadonlyArray<Span>, at: number): Path | null => {
  const from = lineStart(text, at);
  const item = (span: Span) => typeof span.path.at(-1) === "number";
  const deeper = (a: Span, b: Span | undefined) => b === undefined || a.path.length > b.path.length;
  const sooner = (a: Span, b: Span) => (item(a) === item(b) ? deeper(a, b) : item(a));
  let best: Span | undefined;
  for (const span of spans)
    if (
      span.end > from &&
      span.end <= at &&
      (best === undefined || span.end > best.end || (span.end === best.end && deeper(span, best)))
    )
      best = span;
  if (best === undefined)
    for (const span of spans)
      if (
        !span.block &&
        span.start > at &&
        (best === undefined ||
          span.start < best.start ||
          (span.start === best.start && sooner(span, best)))
      )
        best = span;
  return best?.path ?? null;
};

const commentsOf = (text: string, doc: Document.Parsed): ReadonlyArray<Comment> => {
  const known = commentsByDoc.get(doc);
  if (known !== undefined) return known;
  const found: Array<Comment> = [];
  if (text.includes("#")) {
    const { spans, scalars } = spansOf(text, doc);
    for (let at = text.indexOf("#"); at !== -1; at = text.indexOf("#", at + 1)) {
      if ((at > 0 && !/\s/u.test(text[at - 1] ?? "")) || inScalar(scalars, at)) continue;
      const end = lineEndOf(text, at);
      found.push({ at, text: text.slice(at, end), owner: ownerOf(text, spans, at) });
      at = end;
    }
  }
  commentsByDoc.set(doc, found);
  return found;
};

/** Where an edit moves what a path names; null when the edit takes it out. */
const movedPath = (op: Op, path: Path): Path | null => {
  const depth = op.path.length;
  if (!holds(op.path, path)) {
    // The items after one taken out of a list move up.
    const index = op.path.at(-1);
    const list = op.path.slice(0, -1);
    const at = path[list.length];
    return op.op === "set" &&
      op.value === undefined &&
      typeof index === "number" &&
      typeof at === "number" &&
      at > index &&
      holds(list, path)
      ? [...list, at - 1, ...path.slice(list.length + 1)]
      : path;
  }
  if (op.op === "set") return op.value === undefined ? null : path;
  const at = path[depth];
  if (op.op === "push" || at === undefined) return path;
  const swapped = (a: string | number, b: string | number) => (at === a ? b : at === b ? a : at);
  const moved = op.op === "move" ? swapped(op.from, op.to) : at === op.from ? op.to : at;
  return [...op.path, moved, ...path.slice(depth + 1)];
};

/**
 * Every comment stays on what it was on, moved or renamed with it: the exact pairs of place and
 * text, duplicates included. Only what an edit takes out, and the maps it empties, may take their
 * comments along. A first entry into an empty map or list takes the comment inside it.
 */
const commentsKept = (before: Draft, after: Draft, op: Op, meant: Json) => {
  if (before.doc === null || after.doc === null) return false;
  const old = commentsOf(before.text, before.doc);
  if (old.length === 0) return true;
  const removal = op.op === "set" && op.value === undefined;
  const expected = old.flatMap(({ owner, text }) => {
    const path = owner === null ? null : movedPath(op, owner);
    if (owner !== null && path === null) return [];
    const pruned =
      removal && path !== null && holds(path, op.path) && getIn(meant, path) === undefined;
    return pruned ? [] : [JSON.stringify([path, text])];
  });
  const found = commentsOf(after.text, after.doc).map(({ owner, text }) => {
    const parent = owner?.slice(0, -1);
    const first =
      parent !== undefined && owner?.length !== 0 && isEmpty(getIn(before.root, parent));
    return JSON.stringify([first ? parent : owner, text]);
  });
  return same(expected.toSorted(), found.toSorted());
};

/** Where the comment lines right above the line at `at` start: they belong to it. */
const leadOf = (text: string, doc: Document.Parsed, at: number) => {
  const starts = new Set(commentsOf(text, doc).map((comment) => comment.at));
  let start = at;
  while (start > 0) {
    const above = lineStart(text, start - 1);
    if (!starts.has(above + (/^[ \t]*/u.exec(text.slice(above, start))?.[0].length ?? 0))) break;
    start = above;
  }
  return start;
};

// How a value is written.

type Style = string | undefined;
const PRINT = { lineWidth: 0, minContentWidth: 0 } as const;
const PLAIN_KEY = /^[A-Za-z_][\w.-]*$/u;

/** A key as written plainly, unless YAML would read it as something else, such as NULL or true. */
const keyOut = (key: string) =>
  PLAIN_KEY.test(key) && stringify(key, PRINT) === `${key}\n` ? key : JSON.stringify(key);

/** One line of YAML for a scalar, in the quotes it had where they still read the same. */
const scalarOut = (value: Json, style: Style, flow: boolean): string => {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value !== "string") return value === null ? "null" : JSON.stringify(value);
  if (value.includes("\n") || value.includes("\r") || style === "QUOTE_DOUBLE")
    return JSON.stringify(value);
  if (style === "QUOTE_SINGLE") return `'${value.replaceAll("'", "''")}'`;
  const plain = stringify(value, PRINT).replace(/\n$/u, "");
  return flow && /[,[\]{}]/u.test(plain) ? JSON.stringify(value) : plain;
};

const flowOut = (value: Json): string => {
  if (isList(value)) return `[${value.map(flowOut).join(", ")}]`;
  if (isObj(value)) {
    const entries = Object.entries(value);
    return entries.length === 0
      ? "{}"
      : `{ ${entries.map(([key, item]) => `${keyOut(key)}: ${flowOut(item)}`).join(", ")} }`;
  }
  return scalarOut(value, undefined, true);
};

/**
 * A new value on lines of its own, as the yaml library writes it, under a key or a dash at
 * `column`: text with line breaks becomes a literal block. A block that keeps blank lines at its
 * end (`|+`) would take blank lines after it in the file too, so then text is quoted instead.
 */
const linesOut = (wrapped: Json, column: number, step: number, eol: string) => {
  const write = (blockQuote: boolean) => stringify(wrapped, { ...PRINT, indent: step, blockQuote });
  const block = write(true);
  return `${(/[|>]\d*\+$/mu.test(block) ? write(false) : block)
    .replace(/\n$/u, "")
    .split("\n")
    .map((line, index) => (index === 0 || line === "" ? line : `${" ".repeat(column)}${line}`))
    .join(eol)}${eol}`;
};

const isLong = (value: Json) => typeof value === "string" && value.includes("\n");

/** What follows `key:` for a key at `column`, through the end of its last line. */
const afterColon = (
  value: Json,
  column: number,
  eol: string,
  layout: Layout,
  indent = column + 2,
  old?: Style,
) => {
  if (isList(value) && layout === "items")
    return `${eol}${value.map((item) => `${" ".repeat(column + 2)}- ${flowOut(item)}${eol}`).join("")}`;
  if ((isList(value) || isObj(value)) && (layout === "flow" || isEmpty(value)))
    return ` ${flowOut(value)}${eol}`;
  if (!isList(value) && !isObj(value) && !isLong(value))
    return ` ${scalarOut(value, old, false)}${eol}`;
  // The library writes `k:` first; what follows it is the value.
  return linesOut({ k: value }, column, indent - column, eol).slice(2);
};

const itemOut = (value: Json, column: number, eol: string, flow: boolean) => {
  const pad = " ".repeat(column);
  if ((isList(value) || isObj(value)) && (flow || isEmpty(value)))
    return `${pad}- ${flowOut(value)}${eol}`;
  if (!isList(value) && !isObj(value) && !isLong(value))
    return `${pad}- ${scalarOut(value, undefined, false)}${eol}`;
  return `${pad}${linesOut([value], column, 2, eol)}`;
};

const isBlockScalar = (node: Node) =>
  isScalar(node) && (node.type === "BLOCK_LITERAL" || node.type === "BLOCK_FOLDED");

/** How far a block scalar's lines are indented, so a new script lines up with the old one. */
const contentIndentOf = (text: string, node: Node) => {
  const [start, end] = rangeOf(node);
  const match = /^( *)\S/mu.exec(text.slice(lineAfter(text, start), end));
  return match?.[1]?.length;
};

/** A dash and spaces before an item: its lines can be moved or removed whole. */
const dashColumnOf = (text: string, node: Node) => {
  const start = rangeOf(node)[0];
  const head = text.slice(lineStart(text, start), start);
  const match = /^([ \t]*)-[ \t]+$/u.exec(head);
  return match === null ? null : (match[1]?.length ?? 0);
};

// Writing an edit into the text. Each returns the new text, or null when it cannot.

/** The value written where the old one was, on its line; null when it needs lines of its own. */
const inPlace = (text: string, node: Node, value: Json, layout: Layout, old: Style) => {
  const [start, end] = rangeOf(node);
  const flowNode = (isMap(node) || isSeq(node)) && node.flow === true;
  if (!flowNode && !(isScalar(node) && !isBlockScalar(node))) return null;
  // A key with nothing after it yet, such as `runtime:`, takes a space first.
  const pad = start === end && text[start - 1] === ":" ? " " : "";
  if (!isList(value) && !isObj(value))
    return typeof value === "string" && value.includes("\n")
      ? null
      : spliced(text, start, end, `${pad}${scalarOut(value, old, false)}`);
  return layout === "flow" || isEmpty(value) || flowNode
    ? spliced(text, start, end, `${pad}${flowOut(value)}`)
    : null;
};

/** The comment on a value's first line, after the value or a block's header, as in `|- # note`. */
const noteOf = (text: string, colon: number, node: Node) => {
  const [start, end] = rangeOf(node);
  const from = isBlockScalar(node) ? start : start >= lineAfter(text, colon) ? colon + 1 : end;
  const line = text.slice(from, lineEndOf(text, from));
  const rest = isBlockScalar(node) ? line.replace(/^[|>][-+\d]*/u, "") : line;
  return /(?:^|\s)(#.*)$/u.exec(rest)?.[1];
};

/** Everything after a key's colon written again: the value takes lines of its own. */
const afterKey = (text: string, key: Node, node: Node, value: Json, layout: Layout, old: Style) => {
  const colon = text.indexOf(":", rangeOf(key)[1]);
  if (colon === -1) return null;
  const column = columnOf(text, rangeOf(key)[0]);
  const indent = isBlockScalar(node) ? (contentIndentOf(text, node) ?? column + 2) : column + 2;
  const tail = endOf(text, node);
  const note = noteOf(text, colon, node);
  const written = afterColon(value, column, eolOf(text), layout, indent, old);
  // The value's comment stays on its first line.
  const after =
    note === undefined ? written : written.replace(/\r?\n|$/u, (eol) => ` ${note}${eol}`);
  const ending = tail === text.length && !text.endsWith("\n");
  return spliced(text, colon + 1, tail, ending ? after.replace(/\r?\n$/u, "") : after);
};

/**
 * Quotes someone chose, around text that reads the same without them, stay. Quotes a value only
 * needed, such as `""` or a trailing space typed on the way to the next word, do not.
 */
const chosenStyleOf = (node: Node): Style => {
  if (!isScalar(node)) return undefined;
  const { value, type } = node;
  if (type !== "QUOTE_DOUBLE" && type !== "QUOTE_SINGLE") return type;
  return typeof value === "string" && !/^["']/u.test(stringify(value, PRINT)) ? type : undefined;
};

const replaced = (text: string, spot: Spot, value: Json, layout: Layout): string | null => {
  const { node, pair, parent } = spot;
  if (same(node.toJSON(), value)) return text;
  if (parent === null) return null;
  const old = chosenStyleOf(node);
  if (parent.flow === true) {
    const [start, end] = rangeOf(node);
    const out = isList(value) || isObj(value) ? flowOut(value) : scalarOut(value, old, true);
    return spliced(text, start, end, out);
  }
  const written = inPlace(text, node, value, layout, old);
  if (written !== null || pair === null || !isNode(pair.key)) return written;
  return afterKey(text, pair.key, node, value, layout, old);
};

/** An empty flow map or list takes its first entry; a comment inside it stays after the entry. */
const intoEmpty = (text: string, node: Node, whole: string, entry: string) => {
  const [start, end] = rangeOf(node);
  return text.slice(start + 1, end - 1).trim() === ""
    ? spliced(text, start, end, whole)
    : spliced(text, start + 1, start + 1, entry);
};

const insertedPair = (
  text: string,
  map: YAMLMap<Node, Node>,
  key: string,
  value: Json,
  layout: Layout,
) => {
  const eol = eolOf(text);
  const last = map.items.at(-1);
  if (map.flow === true) {
    const entry = `${keyOut(key)}: ${flowOut(value)}`;
    if (last === undefined) return intoEmpty(text, map, `{ ${entry} }`, ` ${entry}`);
    const end = rangeOf(isNode(last.value) ? last.value : last.key)[1];
    return spliced(text, end, end, `, ${entry}`);
  }
  const first = map.items[0];
  if (first === undefined || last === undefined) return null;
  const column = columnOf(text, rangeOf(first.key)[0]);
  const at = endOf(text, isNode(last.value) ? last.value : last.key);
  const line = `${" ".repeat(column)}${keyOut(key)}:${afterColon(value, column, eol, layout)}`;
  return insertedLines(text, at, line, eol);
};

/** A value nested under keys that are not there yet; null under a list index. */
const nested = (rest: Path, value: Json): Json | null => {
  let out: Json = value;
  for (const part of rest.toReversed()) {
    if (typeof part === "number") return null;
    out = { [part]: out };
  }
  return out;
};

const setText = (
  text: string,
  doc: Document.Parsed,
  path: Path,
  value: Json,
  layout: Layout,
): string | null => {
  const spot = spotOf(doc, path);
  if (spot !== null) return replaced(text, spot, value, layout);
  // The nearest part that is there takes the rest.
  for (let depth = path.length - 1; depth >= 0; depth -= 1) {
    const at = spotOf(doc, path.slice(0, depth));
    const key = path[depth];
    const inner = nested(path.slice(depth + 1), value);
    if (at === null || typeof key !== "string" || inner === null) continue;
    const innerLayout = depth === path.length - 1 ? layout : undefined;
    if (isMap<Node, Node>(at.node)) return insertedPair(text, at.node, key, inner, innerLayout);
    if (isScalar(at.node) && at.node.value === null && depth > 0)
      return replaced(text, at, { [key]: inner }, undefined);
    return null;
  }
  const key = path[0];
  const inner = nested(path.slice(1), value);
  if (doc.contents !== null || typeof key !== "string" || inner === null) return null;
  const eol = eolOf(text);
  return insertedLines(
    text,
    text.length,
    `${keyOut(key)}:${afterColon(inner, 0, eol, layout)}`,
    eol,
  );
};

const sizeAt = (doc: Document.Parsed, path: Path) => {
  const node = spotOf(doc, path)?.node;
  return isMap(node) || isSeq(node) ? node.items.length : 0;
};

const removedText = (
  text: string,
  doc: Document.Parsed,
  path: Path,
  keep: boolean,
): string | null => {
  let target = path;
  while (
    !keep &&
    target.length > 1 &&
    prunable(target.slice(0, -1)) &&
    sizeAt(doc, target.slice(0, -1)) === 1
  )
    target = target.slice(0, -1);
  const spot = spotOf(doc, target);
  if (spot === null) return text;
  const { node, parent, index } = spot;
  if (parent === null) return null;
  if (parent.items.length === 1 && target.length > 1) {
    const holder = spotOf(doc, target.slice(0, -1));
    return holder === null ? null : replaced(text, holder, isSeq(parent) ? [] : {}, undefined);
  }
  const startOf = (at: number) => {
    const item = parent.items[at];
    return isNode(item) ? rangeOf(item)[0] : item === undefined ? -1 : rangeOf(item.key)[0];
  };
  const endIn = (at: number) => {
    const item = parent.items[at];
    if (isNode(item)) return rangeOf(item)[1];
    if (item === undefined) return -1;
    return rangeOf(isNode(item.value) ? item.value : item.key)[1];
  };
  const last = index === parent.items.length - 1;
  if (parent.flow === true) {
    if (!last) return spliced(text, startOf(index), startOf(index + 1), "");
    // The last one takes the comma before it, but not a comment after that comma; its own
    // comment, after it on its line, goes with it.
    const from = endIn(index - 1);
    const between = text.slice(from, startOf(index));
    const own = /^[ \t]*,?[ \t]*(?:#[^\r\n]*)?/u.exec(text.slice(endIn(index)))?.[0].length ?? 0;
    const kept = between.includes("#") ? between.replace(",", "") : "";
    return spliced(text, from, endIn(index) + own, kept);
  }
  const start = startOf(index);
  const head = text.slice(lineStart(text, start), start);
  const whole = isSeq(parent) ? dashColumnOf(text, node) !== null : /^[ \t]*$/u.test(head);
  // Its lines go, with the comment lines right above it.
  if (whole) return spliced(text, leadOf(text, doc, lineStart(text, start)), endOf(text, node), "");
  // The first key of a list item, on the dash's line: the next key moves up to it.
  if (isMap(parent) && !last) return spliced(text, start, startOf(index + 1), "");
  return null;
};

const pushedText = (
  text: string,
  doc: Document.Parsed,
  path: Path,
  value: Json,
  flow: boolean,
): string | null => {
  const spot = spotOf(doc, path);
  if (spot === null || (isScalar(spot.node) && spot.node.value === null))
    return setText(text, doc, path, [value], flow ? "items" : undefined);
  const list = spot.node;
  if (!isSeq<Node>(list)) return null;
  const first = list.items[0];
  const last = list.items.at(-1);
  if (list.flow === true) {
    if (last === undefined) return intoEmpty(text, list, `[${flowOut(value)}]`, flowOut(value));
    const end = rangeOf(last)[1];
    return spliced(text, end, end, `, ${flowOut(value)}`);
  }
  if (first === undefined || last === undefined) return null;
  const column = dashColumnOf(text, first);
  if (column === null) return null;
  // A new item matches the first one's style.
  const itemFlow = isMap(first) || isSeq(first) ? first.flow === true : flow;
  const eol = eolOf(text);
  return insertedLines(text, endOf(text, last), itemOut(value, column, eol, itemFlow), eol);
};

const movedText = (
  text: string,
  doc: Document.Parsed,
  path: Path,
  from: number,
  to: number,
): string | null => {
  const list = spotOf(doc, path)?.node;
  if (!isSeq<Node>(list)) return null;
  const a = list.items[Math.min(from, to)];
  const b = list.items[Math.max(from, to)];
  if (a === undefined || b === undefined || Math.abs(from - to) !== 1) return null;
  if (list.flow === true) {
    const [aStart, aEnd] = rangeOf(a);
    const [bStart, bEnd] = rangeOf(b);
    return `${text.slice(0, aStart)}${text.slice(bStart, bEnd)}${text.slice(aEnd, bStart)}${text.slice(aStart, aEnd)}${text.slice(bEnd)}`;
  }
  if (dashColumnOf(text, a) === null || dashColumnOf(text, b) === null) return null;
  // Each item moves with the comment lines right above it.
  const aStart = leadOf(text, doc, lineStart(text, rangeOf(a)[0]));
  const aEnd = endOf(text, a);
  const bStart = leadOf(text, doc, lineStart(text, rangeOf(b)[0]));
  const bEnd = endOf(text, b);
  let aText = text.slice(aStart, aEnd);
  let bText = text.slice(bStart, bEnd);
  if (!bText.endsWith("\n")) {
    bText += eolOf(text);
    aText = aText.replace(/\r?\n$/u, "");
  }
  return `${text.slice(0, aStart)}${bText}${text.slice(aEnd, bStart)}${aText}${text.slice(bEnd)}`;
};

const renamedText = (
  text: string,
  doc: Document.Parsed,
  path: Path,
  from: string,
  to: string,
): string | null => {
  const map = spotOf(doc, path)?.node;
  if (!isMap<Node, Node>(map)) return null;
  const key = map.items.find((pair) => keyText(pair.key) === from)?.key;
  if (!isScalar(key)) return null;
  const [start, end] = rangeOf(key);
  return spliced(
    text,
    start,
    end,
    key.type === "PLAIN" ? keyOut(to) : scalarOut(to, key.type, true),
  );
};

const writtenOf = (text: string, doc: Document.Parsed, op: Op): string | null => {
  switch (op.op) {
    case "set":
      return op.value === undefined
        ? removedText(text, doc, op.path, op.keep === true)
        : setText(text, doc, op.path, op.value, op.layout);
    case "push":
      return pushedText(text, doc, op.path, op.value, op.flow);
    case "move":
      return movedText(text, doc, op.path, op.from, op.to);
    case "rename":
      return renamedText(text, doc, op.path, op.from, op.to);
  }
};

const written = (draft: Draft, ops: ReadonlyArray<Op>): Draft | null => {
  let meant: Json = draft.root;
  let next = draft;
  for (const op of ops) {
    const plan = planned(meant, op);
    if (plan === FAIL || plan === undefined || next.doc === null) return null;
    meant = plan;
    let text: string | null;
    try {
      text = writtenOf(next.text, next.doc, op);
    } catch {
      text = null;
    }
    if (text === null) return null;
    if (text === next.text) continue;
    const after = draftOf(text);
    if (after.doc === null || after.yamlOnly !== null || !commentsKept(next, after, op, plan))
      return null;
    next = after;
  }
  return same(next.root, isObj(meant) ? meant : {}) ? next : null;
};

/**
 * One form edit: the new draft, or null when the text cannot say it without changing more than
 * the edit meant, or without losing or moving a comment. Each step is parsed once, and the result
 * must hold exactly the meant value.
 */
export const edited = (draft: Draft, ops: ReadonlyArray<Op>): Draft | null =>
  draft.doc === null || draft.yamlOnly !== null ? null : written(draft, ops);

// ---------------------------------------------------------------------------------------------
// The parts of the format the form shows. Everything else stays as written and is listed.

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
  description: true,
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
  ports: { "#": { name: true, containerPort: true, protocol: true, http: true } },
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
  managedFiles: { "#": { target: true, content: true, executable: true, templated: true } },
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

/** Parts of the file the form does not show. They stay exactly as written when you save. */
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
