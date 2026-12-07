import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Str from "effect/String";

import { type Codec, scalarText } from "./Codec.ts";
import { codeOf, fromLines, hex4, toLines } from "./Text.ts";

interface Logical {
  readonly start: number;
  readonly end: number;
  readonly key: string;
  readonly prefix: string;
  readonly raw: string;
}

/** `java.util.Properties` strips only space, tab, and form feed around keys and values. */
const LEADING = /^[ \t\f]*/u;
const isSpace = (character: string | undefined) =>
  character === " " || character === "\t" || character === "\f";
const isSeparator = (character: string | undefined) => character === "=" || character === ":";
const trimLead = (line: string) => Str.replace(LEADING, "")(line);

/** Comment and blank lines never continue onto the next line, even with a trailing backslash. */
const isComment = (line: string) => /^(?:[#!]|$)/u.test(trimLead(line));

/** An odd run of trailing backslashes joins the next line of a logical entry. */
const hasOddBackslashes = (line: string) =>
  (line.length - Str.replace(/\\+$/u, "")(line).length) % 2 === 1;

const LETTERS: Readonly<Record<string, string>> = { t: "\t", n: "\n", r: "\r", f: "\f" };

const unescape = (text: string) => {
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? "";
    if (character !== "\\") {
      out += character;
      continue;
    }
    const next = text[index + 1] ?? "";
    const digits = Str.slice(index + 2, index + 6)(text);
    if (next === "u" && /^[0-9a-f]{4}$/iu.test(digits)) {
      out += String.fromCharCode(Number.parseInt(digits, 16));
      index += 5;
    } else {
      out += LETTERS[next] ?? next;
      index += 1;
    }
  }
  return out;
};

const VALUE_ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\\\",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\f": "\\f",
};
/** Keys also escape separators, spaces and comment starts. */
const KEY_ESCAPES: Readonly<Record<string, string>> = {
  ...VALUE_ESCAPES,
  " ": "\\ ",
  "=": "\\=",
  ":": "\\:",
  "#": "\\#",
  "!": "\\!",
};

const escapeCharacter = (character: string, table: Readonly<Record<string, string>>) => {
  const code = codeOf(character);
  return table[character] ?? (code < 0x20 || code === 0x7f ? `\\u${hex4(code)}` : character);
};

/** Values escape only a leading space, which `Properties.load` would otherwise strip. */
const escape = (text: string, isKey: boolean) => {
  const body = Arr.join(
    Arr.map(Arr.fromIterable(text), (character) =>
      escapeCharacter(character, isKey ? KEY_ESCAPES : VALUE_ESCAPES),
    ),
    "",
  );
  return !isKey && Str.startsWith(" ")(text) ? `\\${body}` : body;
};

const keyEndOf = (logical: string, from: number) => {
  let cursor = from;
  while (cursor < logical.length) {
    const character = logical[cursor];
    if (isSeparator(character) || isSpace(character)) break;
    cursor += character === "\\" ? 2 : 1;
  }
  return Math.min(cursor, logical.length);
};

const skipSpaces = (logical: string, from: number) => {
  let cursor = from;
  while (isSpace(logical[cursor])) cursor += 1;
  return cursor;
};

const parseLine = (logical: string) => {
  const keyStart = logical.length - trimLead(logical).length;
  const keyEnd = keyEndOf(logical, keyStart);
  const spaced = skipSpaces(logical, keyEnd);
  const cursor = skipSpaces(logical, isSeparator(logical[spaced]) ? spaced + 1 : spaced);
  const written = Str.slice(0, cursor)(logical);
  return {
    key: unescape(Str.slice(keyStart, keyEnd)(logical)),
    prefix: cursor > keyEnd ? written : `${written}=`,
    raw: Str.slice(cursor)(logical),
  };
};

const entries = (lines: ReadonlyArray<string>): Array<Logical> => {
  const found: Array<Logical> = [];
  let index = 0;
  while (index < lines.length) {
    const start = index;
    if (isComment(lines[start] ?? "")) {
      index += 1;
      continue;
    }
    let end = start;
    while (hasOddBackslashes(lines[end] ?? "") && end + 1 < lines.length) end += 1;
    index = end + 1;
    const pieces = Arr.map(Arr.range(start, end), (line) => {
      const text = lines[line] ?? "";
      const piece = line === start ? text : trimLead(text);
      return line < end ? Str.slice(0, -1)(piece) : piece;
    });
    found.push({ start, end, ...parseLine(Arr.join(pieces, "")) });
  }
  return found;
};

const lastEntry = (lines: ReadonlyArray<string>, key: string) =>
  Arr.findLast(entries(lines), (entry) => entry.key === key);

export const codec: Codec = {
  flat: true,
  set: (text, key, value) => {
    const parsed = toLines(text);
    const encoded = escape(scalarText(value), false);
    const found = entries(parsed.lines);
    const existing = Arr.findLast(found, (entry) => entry.key === key);
    if (Option.isSome(existing)) {
      const { start, end, prefix } = existing.value;
      parsed.lines.splice(start, end - start + 1, `${prefix}${encoded}`);
      return Result.succeed(fromLines(parsed, false));
    }
    const trailing = found.at(-1);
    if (
      trailing !== undefined &&
      trailing.end === parsed.lines.length - 1 &&
      hasOddBackslashes(parsed.lines.at(-1) ?? "")
    ) {
      parsed.lines.push("");
    }
    parsed.lines.push(`${escape(key, true)}=${encoded}`);
    return Result.succeed(fromLines(parsed, true));
  },
  get: (text, key) =>
    Result.succeed(
      lastEntry(toLines(text).lines, key).pipe(
        Option.map((entry) => unescape(entry.raw)),
        Option.getOrUndefined,
      ),
    ),
  readings: (text) => {
    const all = new Map<string, string>();
    for (const entry of entries(toLines(text).lines)) {
      all.set(entry.key, unescape(entry.raw));
    }
    return Result.succeed([all]);
  },
};
