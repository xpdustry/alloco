import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as Result from "effect/Result";
import * as Str from "effect/String";

interface Lines {
  readonly lines: Array<string>;
  readonly eol: string;
  readonly trailing: boolean;
}

export const eolOf = (text: string) => (Str.includes("\r\n")(text) ? "\r\n" : "\n");

export const toLines = (text: string): Lines => {
  const eol = eolOf(text);
  if (text === "") return { lines: [], eol, trailing: true };
  const lines: Array<string> = Str.split(text, eol);
  const trailing = Str.endsWith(eol)(text);
  if (trailing) lines.pop();
  return { lines, eol, trailing };
};

/** Ensures files that grew end with a newline, even when they originally had none. */
export const fromLines = ({ lines, eol, trailing }: Lines, grew: boolean) =>
  lines.length === 0 ? "" : `${Arr.join(lines, eol)}${trailing || grew ? eol : ""}`;

export const codeOf = (character: string) =>
  Option.getOrElse(Str.codePointAt(0)(character), () => 0);

/** C0 controls, DEL, and Unicode NEL/LS/PS: YAML rejects raw DEL and YAML 1.1 folds NEL/LS/PS. */
const isControl = (code: number) =>
  code < 0x20 || code === 0x7f || code === 0x85 || code === 0x20_28 || code === 0x20_29;

export const hasControl = (text: string) =>
  Arr.some(Arr.fromIterable(text), (c) => isControl(codeOf(c)));

export const hex4 = (code: number) => Str.padStart(4, "0")(code.toString(16));

/** Double-quotes text using JSON escapes, which YAML double quotes parse identically. */
export const quoted = (text: string) => {
  let out = '"';
  for (const character of text) {
    const code = codeOf(character);
    if (character === '"') out += '\\"';
    else if (character === "\\") out += "\\\\";
    else if (character === "\n") out += "\\n";
    else if (character === "\r") out += "\\r";
    else if (character === "\t") out += "\\t";
    else if (isControl(code)) out += `\\u${hex4(code)}`;
    else out += character;
  }
  return `${out}"`;
};

export const pathOf = (key: string) => Arr.filter(Str.split(key, "."), (part) => part !== "");

export const textOf = (value: unknown) => {
  if (value instanceof Date) return value.toISOString();
  return Predicate.isString(value) || Predicate.isNumber(value) || Predicate.isBoolean(value)
    ? String(value)
    : undefined;
};

export const isTree = (node: unknown): node is Readonly<Record<string, unknown>> =>
  Predicate.isObject(node) && !(node instanceof Date) && !(node instanceof Map);

/** Reads `path` through tables only; arrays are not addressable. */
export const leafAt = (tree: unknown, path: ReadonlyArray<string>) => {
  if (tree instanceof Map && path.length === 1) {
    const key = path[0] ?? "";
    return tree.has(key) ? Option.some(tree.get(key)) : Option.none();
  }
  return Arr.reduce(path, Option.some(tree), (node, part) =>
    Option.flatMap(node, (current) =>
      isTree(current) && Rec.has(current, part) ? Option.some(current[part]) : Option.none(),
    ),
  );
};

/** Catches parser throws on hostile input (alias bombs, deep nesting) as failures. */
export const attempt = <A>(read: () => A): Result.Result<A, string> => {
  try {
    return Result.succeed(read());
  } catch (error) {
    return Result.fail(error instanceof Error ? (Str.split(error.message, "\n")[0] ?? "") : "");
  }
};
