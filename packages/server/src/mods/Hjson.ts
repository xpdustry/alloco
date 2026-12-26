/**
 * Hjson (https://hjson.github.io/syntax.html) as Mindustry reads mod metadata, through Arc's
 * `arc.util.serialization.Jval`. Unlike the spec, a quoteless value also ends at a comment, `]` or
 * `}`, and loses one trailing comma. Quoted strings may span lines. Numbers keep their text.
 */
export type Value =
  | string
  | boolean
  | null
  | ReadonlyArray<Value>
  | { readonly [key: string]: Value };

export type Fields = { readonly [key: string]: Value };

export const isFields = (value: Value | undefined): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

class Malformed {}

const PUNCTUATION = new Set([",", ":", "[", "]", "{", "}"]);
const ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  "'": "'",
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};
const MAX_DEPTH = 64;
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;
const ENDS = new Set(["", "\n", "\r", "]", "}", "#"]);
const KEYWORDS = new Map<string, Value>([
  ["true", true],
  ["false", false],
  ["null", null],
]);
const typedOf = (word: string): Value | undefined =>
  KEYWORDS.has(word) ? KEYWORDS.get(word) : NUMBER.test(word) ? word : undefined;

const reader = (text: string) => {
  let at = 0;
  let depth = 0;
  const peek = (offset = 0) => text[at + offset] ?? "";
  const fail = (): never => {
    throw new Malformed();
  };
  const skip = () => {
    for (;;) {
      const ch = peek();
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") at++;
      else if (ch === "#" || (ch === "/" && peek(1) === "/")) {
        while (at < text.length && peek() !== "\n") at++;
      } else if (ch === "/" && peek(1) === "*") {
        const end = text.indexOf("*/", at + 2);
        at = end === -1 ? fail() : end + 2;
      } else return;
    }
  };
  const quoted = (quote: string) => {
    let out = "";
    for (at++; ; at++) {
      const start = at;
      while (at < text.length && text[at] !== quote && text[at] !== "\\") at++;
      out += text.slice(start, at);
      const ch = peek();
      if (ch === "") return fail();
      if (ch === quote) {
        at++;
        return out;
      }
      if (peek(1) === "u") {
        out += String.fromCharCode(Number.parseInt(text.slice(at + 2, at + 6), 16));
        at += 5;
      } else {
        at++;
        out += ESCAPES[peek()] ?? fail();
      }
    }
  };
  const multiline = () => {
    const end = text.indexOf("'''", at + 3);
    if (end === -1) return fail();
    const indent = at - (text.lastIndexOf("\n", at) + 1);
    const lines = text
      .slice(at + 3, end)
      .replace(/^[ \t]*\r?\n/u, "")
      .replace(/\r?\n[ \t]*$/u, "")
      .split("\n");
    at = end + 3;
    return lines
      .map((line) => line.replace(new RegExp(`^[ \\t]{0,${indent}}`, "u"), ""))
      .join("\n");
  };
  const quoteless = (inArray: boolean): Value => {
    const start = at;
    for (; ; at++) {
      const ch = peek();
      const eol =
        ENDS.has(ch) ||
        (ch === "/" && (peek(1) === "/" || peek(1) === "*")) ||
        (ch === "," && inArray);
      if (!eol && ch !== ",") continue;
      const raw = text.slice(start, at);
      const typed = typedOf(raw.trim());
      if (typed !== undefined) return typed;
      if (eol) return raw.replace(/,$/u, "").trim();
    }
  };
  const key = () => {
    skip();
    if (peek() === '"' || peek() === "'") return quoted(peek());
    const start = at;
    while (at < text.length && !PUNCTUATION.has(peek()) && !/\s/u.test(peek())) at++;
    return at === start ? fail() : text.slice(start, at);
  };
  const members = (close: string) => {
    const out: Record<string, Value> = {};
    for (;;) {
      skip();
      if (peek() === close) {
        at++;
        return out;
      }
      const name = key();
      skip();
      if (peek() !== ":") return fail();
      at++;
      out[name] = value();
      skip();
      if (peek() === ",") at++;
    }
  };
  const elements = () => {
    const out: Array<Value> = [];
    for (at++; ;) {
      skip();
      if (peek() === "]") {
        at++;
        return out;
      }
      out.push(value(true));
      skip();
      if (peek() === ",") at++;
    }
  };
  const value = (inArray = false): Value => {
    skip();
    const ch = peek();
    if (ch === "{" || ch === "[") {
      if (++depth > MAX_DEPTH) return fail();
      at += ch === "{" ? 1 : 0;
      const nested = ch === "{" ? members("}") : elements();
      depth--;
      return nested;
    }
    if (ch === "'" && peek(1) === "'" && peek(2) === "'") return multiline();
    if (ch === '"' || ch === "'") return quoted(ch);
    if (ch === "" || PUNCTUATION.has(ch)) return fail();
    return quoteless(inArray);
  };
  const root = (): Value => {
    skip();
    if (peek() !== "{" && peek() !== "[") return members("");
    const found = value();
    skip();
    return at < text.length ? fail() : found;
  };
  return root;
};

/** The document as a value, or `undefined` when it is not Hjson. */
export const parse = (text: string): Value | undefined => {
  try {
    return reader(text)();
  } catch (error) {
    if (error instanceof Malformed) return undefined;
    throw error;
  }
};
