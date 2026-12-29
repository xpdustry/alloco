/** Reads a `.env` file. What tools read in different ways is refused by its line, never quoted. */
import { Catalog } from "@alloco/contract";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const isKey = Schema.is(Catalog.VariableKey);

const BLANK = /[ \t]*(?:#[^\n]*)?(?:\n|$)/uy;
const NAME = /[ \t]*(?:export[ \t]+)?([^\s=]+)[ \t]*=[ \t]*/uy;
const QUOTED = /(?:'([^']*)'|`([^`]*)`|"((?:[^"\\]|\\[^])*)")[ \t]*(?:#[^\n]*)?(?:\n|$)/uy;
const PLAIN = /([^\n]*)(?:\n|$)/uy;

const ESCAPES = new Map([
  ["\\n", "\n"],
  ["\\r", "\r"],
  ["\\t", "\t"],
  ['\\"', '"'],
  ["\\\\", "\\"],
]);

const EXPANDS = "some tools expand $ here; put the value in single quotes to keep it";

const unescaped = (text: string): Result.Result<string, string> => {
  if (text.includes("$")) return Result.fail(EXPANDS);
  const escapes = text.match(/\\[^]/gu) ?? [];
  return escapes.every((escape) => ESCAPES.has(escape))
    ? Result.succeed(text.replace(/\\[^]/gu, (escape) => ESCAPES.get(escape) ?? escape))
    : Result.fail('double quotes take only \\n \\r \\t \\" and \\\\; use single quotes');
};

const unquoted = (text: string): Result.Result<string, string> => {
  if (/^['"`]/u.test(text)) {
    return Result.fail("the quote does not close, or more than a comment follows it");
  }
  if (text.startsWith("#")) return Result.fail("quote a value that starts with #");
  const value = text.replace(/[ \t]#.*$/su, "").replace(/[ \t]+$/u, "");
  if (/^\s|\s$/u.test(value)) {
    return Result.fail("the value starts or ends with white space that is no space or tab");
  }
  return value.includes("$") ? Result.fail(EXPANDS) : Result.succeed(value);
};

/** Every `KEY=VALUE` of `text`, in order, or the first line that cannot be read for certain. */
export const parse = (
  text: string,
): Result.Result<ReadonlyArray<readonly [key: string, value: string]>, string> => {
  const source = text.replaceAll("\r\n", "\n");
  let at = 0;
  const take = (pattern: RegExp) => {
    pattern.lastIndex = at;
    const found = pattern.exec(source);
    if (found !== null) at = pattern.lastIndex;
    return found;
  };
  const lineAt = (offset: number) => source.slice(0, offset).split("\n").length;
  const refuse = (offset: number, why: string) => Result.fail(`line ${lineAt(offset)}: ${why}`);

  // A decoder leaves U+FFFD for bytes that are not UTF-8.
  const stray = source.search(/[\r\0\uFFFD]/u);
  if (stray >= 0)
    return refuse(stray, "it has a carriage return alone, a NUL or a byte that is not UTF-8");
  const values = new Map<string, string>();
  while (at < source.length) {
    if (take(BLANK) !== null) continue;
    const start = at;
    const key = take(NAME)?.[1];
    if (key === undefined) return refuse(start, "expected KEY=VALUE, a # comment or a blank line");
    if (!isKey(key)) {
      return refuse(start, "a KEY takes letters, digits and _, and does not start with a digit");
    }
    if (values.has(key)) return refuse(start, `${key} is set twice`);
    const quoted = take(QUOTED);
    const value =
      quoted === null
        ? unquoted(take(PLAIN)?.[1] ?? "")
        : quoted[3] === undefined
          ? Result.succeed(quoted[1] ?? quoted[2] ?? "")
          : unescaped(quoted[3]);
    if (Result.isFailure(value)) return refuse(start, value.failure);
    values.set(key, value.success);
  }
  return Result.succeed([...values]);
};
