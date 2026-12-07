import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Str from "effect/String";

import { type Codec, type Scalar, scalarText } from "./Codec.ts";
import { fromLines, hasControl, toLines } from "./Text.ts";

const isBlank = (line: string) => Str.trim(line) === "";

const indices = (items: ReadonlyArray<unknown>) => Arr.map(items, (_, index) => index);

const lastIndex = <A>(items: ReadonlyArray<A>, predicate: (item: A, index: number) => boolean) =>
  Option.getOrUndefined(Arr.findLastIndex(items, predicate));

const HEADER = /^\s*\[(?<name>[^\]]*)\]\s*(?:[;#].*)?$/u;
const KEY = /^(?<lead>\s*)(?<key>[^\s=:;#[][^=:]*?)(?<sep>\s*[=:]\s*)(?<rest>.*)$/u;

const target = (
  key: string,
): Result.Result<{ readonly section: string | null; readonly name: string }, string> => {
  if (!Str.startsWith("[")(key)) return Result.succeed({ section: null, name: key });
  const close = Option.getOrUndefined(Str.indexOf("].")(key));
  return close === undefined
    ? Result.fail(`${key} is not [section].key`)
    : Result.succeed({ section: Str.slice(1, close)(key), name: Str.slice(close + 2)(key) });
};

/** Matches a double-quoted value followed only by an optional comment. */
const QUOTED = /^"(?<value>.*?)"(?<comment>\s*(?:[;#].*)?)$/u;
/** Characters that require quoting so unquoted parsing does not truncate or strip them. */
const NEEDS_QUOTES = /[;#]|^\s|\s$|^".*"$|^'.*'$/u;

/**
 * Splits a value from a trailing `;` or `#` comment (INI recognizes comments after whitespace).
 * Double-quoted values are taken verbatim: INI dialects agree on stripping outer quotes, not on
 * escapes inside them, so escapes are neither read nor written.
 */
const splitComment = (rest: string) => {
  const wrapped = QUOTED.exec(rest)?.groups;
  if (wrapped !== undefined) {
    return { value: wrapped["value"] ?? "", quoted: true, comment: wrapped["comment"] ?? "" };
  }
  const match = /\s;/u.exec(rest);
  const value = Str.trimEnd(match === null ? rest : Str.slice(0, match.index)(rest));
  return { value, quoted: false, comment: match === null ? "" : Str.slice(value.length)(rest) };
};

const encode = (value: Scalar, wasQuoted: boolean): Result.Result<string, string> => {
  const text = scalarText(value);
  if (hasControl(text)) {
    return Result.fail("INI values cannot hold line breaks or control characters");
  }
  const quote = wasQuoted || NEEDS_QUOTES.test(text);
  if (quote && Str.includes('"')(text)) {
    return Result.fail("INI values needing quotes cannot contain double quotes");
  }
  return Result.succeed(quote ? `"${text}"` : text);
};

const headerName = (line: string) => {
  const name = HEADER.exec(line)?.groups?.["name"];
  return name === undefined ? undefined : Str.trim(name);
};

const sectionsOf = (lines: ReadonlyArray<string>) => {
  let current: string | null = null;
  return Arr.map(lines, (line): string | null | undefined => {
    const name = headerName(line);
    if (name === undefined) return current;
    current = name;
    return undefined;
  });
};

const keyOf = (line: string) => {
  const key = KEY.exec(line)?.groups?.["key"];
  return key === undefined ? undefined : Str.trim(key);
};

const valueOf = (line: string) => splitComment(KEY.exec(line)?.groups?.["rest"] ?? "").value;

const find = (lines: ReadonlyArray<string>, section: string | null, name: string) => {
  const sections = sectionsOf(lines);
  return lastIndex(
    lines,
    (line, index) =>
      sections[index] !== undefined && sections[index] === section && keyOf(line) === name,
  );
};

const separatorOf = (lines: ReadonlyArray<string>) =>
  Option.getOrElse(
    Arr.findFirst(lines, (line) =>
      headerName(line) === undefined
        ? Option.fromNullishOr(KEY.exec(line)?.groups?.["sep"])
        : Option.none(),
    ),
    () => "=",
  );

const replaceValue = (lines: Array<string>, index: number, name: string, value: Scalar) => {
  const groups = KEY.exec(lines[index] ?? "")?.groups ?? {};
  const { comment, quoted: wasQuoted } = splitComment(groups["rest"] ?? "");
  return Result.map(encode(value, wasQuoted), (encoded) => {
    lines[index] =
      `${groups["lead"] ?? ""}${groups["key"] ?? name}${groups["sep"] ?? "="}${encoded}${comment}`;
  });
};

const insertKey = (lines: Array<string>, section: string | null, line: string) => {
  const sections = sectionsOf(lines);
  const members = Arr.filter(indices(lines), (at) =>
    section === null
      ? sections[at] === null
      : sections[at] === section || headerName(lines[at] ?? "") === section,
  );
  const anchor = Arr.findLast(members, (at) => !isBlank(lines[at] ?? ""));
  if (Option.isSome(anchor)) {
    lines.splice(anchor.value + 1, 0, line);
    return;
  }
  if (section === null) {
    lines.unshift(line);
    return;
  }
  if (lines.length > 0 && !isBlank(lines.at(-1) ?? "")) lines.push("");
  lines.push(`[${section}]`, line);
};

export const codec: Codec = {
  flat: true,
  set: (text, key, value) =>
    Result.flatMap(target(key), ({ section, name }) => {
      const parsed = toLines(text);
      const index = find(parsed.lines, section, name);
      if (index !== undefined) {
        return Result.map(replaceValue(parsed.lines, index, name, value), () =>
          fromLines(parsed, false),
        );
      }
      return Result.map(encode(value, false), (encoded) => {
        insertKey(parsed.lines, section, `${name}${separatorOf(parsed.lines)}${encoded}`);
        return fromLines(parsed, true);
      });
    }),
  get: (text, key) =>
    Result.map(target(key), ({ section, name }) => {
      const lines = toLines(text).lines;
      const index = find(lines, section, name);
      return index === undefined ? undefined : valueOf(lines[index] ?? "");
    }),
  readings: (text) => {
    const lines = toLines(text).lines;
    const sections = sectionsOf(lines);
    const all = new Map<string, string>();
    for (const index of indices(lines)) {
      const section = sections[index];
      const line = lines[index] ?? "";
      const name = keyOf(line);
      if (section === undefined || name === undefined) continue;
      all.set(section === null ? name : `[${section}].${name}`, valueOf(line));
    }
    return Result.succeed([all]);
  },
};
