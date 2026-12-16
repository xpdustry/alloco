/**
 * Reads a `.env` file for `variable set --dotenv`, whole or not at all. Where Docker Compose and the
 * `dotenv` package read a line differently, it is refused rather than guessed. A problem names its
 * line by number, never by its text, which may hold a secret.
 *
 * - Only space and tab are blanks; a line is blank, a `#` comment, or `[export] KEY=VALUE`.
 * - Unquoted, a value ends at the line's end, or at a `#` after a space or tab: `hunter#2` stays
 *   whole. One that starts with `#`, or holds `$`, which Compose expands, is refused.
 * - `'…'` and `` `…` `` take their content as written; `"…"` knows `\n \r \t \" \\`, refuses any
 *   other escape, and `$`. Quoted values may span lines; a line inside one sets nothing.
 * - After a closing quote only blanks and a comment may follow, and a quote must close.
 * - Lines end with `\n` or `\r\n`. A `\r` alone, which some readers take as a line end, and a NUL
 *   byte, which no environment holds, are refused wherever they stand, comments included.
 */
import { Catalog } from "@alloco/contract";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface Entry {
  readonly key: string;
  readonly value: string;
}

export type Parsed =
  | { readonly _tag: "Entries"; readonly entries: ReadonlyArray<Entry> }
  | { readonly _tag: "Problem"; readonly problem: string };

interface Refused {
  readonly refused: string;
}

const isKey = Schema.is(Catalog.VariableKey);
const encodeValue = Schema.encodeOption(Catalog.VariableValue);

/** Why alloco does not hold `value`, if it does not: the limit is on the wire's escaped form. */
export const refusalOf = (key: string, value: string) =>
  value.includes("\0")
    ? `the value of ${key} holds a NUL byte, which no variable can`
    : Option.isNone(encodeValue(value))
      ? `the value of ${key} is longer than 65,536 characters`
      : undefined;

const EXPORT = /^export[ \t]+/u;
/** What may follow a closing quote on its line. */
const TAIL = /^[ \t]*(?:#.*)?$/u;
/** Whitespace that is not a space, a tab or a line end: readers disagree on it. */
const ODD_BLANK = /[^\S \t\n]/u;
/** What no file may hold once `\r\n` is `\n`. */
const STRAY = /[\r\0]/u;
const QUOTES: ReadonlySet<string> = new Set(['"', "'", "`"]);
const ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  r: "\r",
  t: "\t",
  '"': '"',
  "\\": "\\",
};

const isBlank = (char: string | undefined) => char === " " || char === "\t";
/** Where `text` stops being blank, from `at` on. A scan: a pattern would go back over long runs. */
const pastBlanks = (text: string, at: number) => {
  let start = at;
  while (isBlank(text[start])) start += 1;
  return start;
};
const trimEnd = (text: string) => {
  let end = text.length;
  while (end > 0 && isBlank(text[end - 1])) end -= 1;
  return text.slice(0, end);
};

const refuse = (refused: string): Refused => ({ refused });
const blanks = (line: number) =>
  refuse(
    `line ${line}: only spaces and tabs count as blanks; remove the other one, or quote the value`,
  );
const dollar = (line: number) =>
  refuse(
    `line ${line}: Docker Compose expands $ here; put the value in single quotes to keep it as written`,
  );

interface Closed {
  readonly value: string;
  /** Just past the closing quote. */
  readonly end: number;
  /** The line the closing quote is on. */
  readonly line: number;
}

/** The quoted value whose quote is at `open` in `source`, on `line`. */
const quoted = (source: string, open: number, line: number): Closed | Refused => {
  const quote = source[open] ?? "";
  let value = "";
  let on = line;
  for (let at = open + 1; at < source.length; at += 1) {
    const char = source[at] ?? "";
    if (char === quote) return { value, end: at + 1, line: on };
    if (char === "\n") on += 1;
    if (quote === '"' && char === "$") return dollar(on);
    if (quote === '"' && char === "\\") {
      const escaped = ESCAPES[source[at + 1] ?? ""];
      if (escaped === undefined) {
        return refuse(
          `line ${on}: double quotes know only the escapes \\n \\r \\t \\" and \\\\; put the value in single quotes to keep a backslash`,
        );
      }
      value += escaped;
      at += 1;
    } else {
      value += char;
    }
  }
  return refuse(`line ${line} opens a quote that never closes`);
};

/** An unquoted value: the rest of its line, up to a `#` after a blank. */
const unquoted = (rest: string, line: number): string | Refused => {
  if (rest.startsWith("#")) {
    return refuse(
      `line ${line}: a value that starts with # is a comment to some tools and not to others; quote it`,
    );
  }
  const comment = rest.search(/[ \t]#/u);
  const value = trimEnd(comment === -1 ? rest : rest.slice(0, comment));
  if (value.includes("$")) return dollar(line);
  return /^\s|\s$|[\r\v\f]/u.test(value) ? blanks(line) : value;
};

const isRefused = (value: unknown): value is Refused =>
  typeof value === "object" && value !== null && "refused" in value;

/** A value read, and where the next line starts. */
interface Value {
  readonly value: string;
  readonly next: number;
  readonly nextLine: number;
}

/** The value at `start` in `source`, on `line`, which ends at `end` unless the value is quoted. */
const valueAt = (source: string, start: number, end: number, line: number): Value | Refused => {
  if (!QUOTES.has(source[start] ?? "")) {
    const read = unquoted(source.slice(start, end), line);
    return isRefused(read) ? read : { value: read, next: end + 1, nextLine: line + 1 };
  }
  const closed = quoted(source, start, line);
  if (isRefused(closed)) return closed;
  const after = source.indexOf("\n", closed.end);
  const tailEnd = after === -1 ? source.length : after;
  if (!TAIL.test(source.slice(closed.end, tailEnd))) {
    return refuse(`line ${closed.line} has more than a comment after its closing quote`);
  }
  return { value: closed.value, next: tailEnd + 1, nextLine: closed.line + 1 };
};

/** The `KEY=VALUE` that starts the line from `at` to `end`, numbered `line`. */
const assignment = (
  source: string,
  at: number,
  end: number,
  line: number,
): (Value & { readonly key: string }) | Refused => {
  const whole = source.slice(at, end);
  const equals = whole.indexOf("=");
  const named = whole.slice(pastBlanks(whole, 0), Math.max(equals, 0));
  const key = trimEnd(named.slice(EXPORT.exec(named)?.[0].length ?? 0));
  if (key === "" || /[ \t]/u.test(key)) {
    return ODD_BLANK.test(whole) ? blanks(line) : refuse(`line ${line} is not KEY=VALUE`);
  }
  if (!isKey(key)) {
    return ODD_BLANK.test(key)
      ? blanks(line)
      : refuse(
          `line ${line}: a name takes up to 128 letters, digits and _, and does not start with a digit`,
        );
  }
  const read = valueAt(source, at + pastBlanks(whole, equals + 1), end, line);
  if (isRefused(read)) return read;
  const refusal = refusalOf(key, read.value);
  return refusal === undefined ? { ...read, key } : refuse(`line ${line}: ${refusal}`);
};

/** Every `KEY=VALUE` of `text`, a UTF-8 BOM and CRLF line ends allowed, or the first problem. */
export const parse = (text: string): Parsed => {
  const problem = (refused: Refused): Parsed => ({ _tag: "Problem", problem: refused.refused });
  const source = text.replace(/^\uFEFF/u, "").replace(/\r\n/gu, "\n");
  const stray = source.search(STRAY);
  if (stray !== -1) {
    const on = source.slice(0, stray).split("\n").length;
    return problem(
      refuse(
        source[stray] === "\0"
          ? `line ${on} holds a NUL byte, which no variable can`
          : `line ${on} holds a carriage return alone; end lines with \\n or \\r\\n, and write one in a value as "\\r"`,
      ),
    );
  }
  const entries: Array<Entry> = [];
  const seen = new Map<string, number>();
  let at = 0;
  let line = 1;
  while (at <= source.length) {
    const newline = source.indexOf("\n", at);
    const end = newline === -1 ? source.length : newline;
    const first = pastBlanks(source, at);
    if (first >= end || source[first] === "#") {
      at = end + 1;
      line += 1;
      continue;
    }
    const read = assignment(source, at, end, line);
    if (isRefused(read)) return problem(read);
    const before = seen.get(read.key);
    if (before !== undefined) {
      return problem(refuse(`line ${line} sets the same name as line ${before}`));
    }
    seen.set(read.key, line);
    entries.push({ key: read.key, value: read.value });
    at = read.next;
    line = read.nextLine;
  }
  if (entries.length === 0) return problem(refuse("the file sets no variables"));
  return { _tag: "Entries", entries };
};
