import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Str from "effect/String";
import * as Yaml from "yaml";

import { type Codec, type Scalar, scalarText } from "./Codec.ts";
import { attempt, eolOf, hasControl, pathOf, quoted, textOf } from "./Text.ts";

const PLAIN = /^[A-Za-z0-9_./][A-Za-z0-9_ ./-]*$/u;
/** Bukkit and Paper load YAML 1.1 (SnakeYAML); other tools default to 1.2. */
const VERSIONS = ["1.1", "1.2"] as const;

type Node = unknown;

const documentOf = (text: string): Result.Result<Yaml.Document.Parsed | undefined, string> => {
  const documents = Yaml.parseAllDocuments(text);
  if (documents.length > 1) return Result.fail("the file holds several YAML documents");
  const [document] = documents;
  const error = document?.errors[0];
  return error === undefined
    ? Result.succeed(document)
    : Result.fail(`the file is not valid YAML: ${Str.split(error.message, "\n")[0] ?? ""}`);
};

/** Returns true when both YAML 1.1 and 1.2 parse `text` back as the same string (rejecting `y`, `0o17`, dates, etc.). */
const plainSafe = (text: string) =>
  PLAIN.test(text) &&
  Str.trimEnd(text) === text &&
  Arr.every(VERSIONS, (version) => {
    const document = Yaml.parseDocument(text, { version });
    return document.errors.length === 0 && document.toJS() === text;
  });

const encodeNumber = (value: number) =>
  Number.isNaN(value)
    ? ".nan"
    : Number.isFinite(value)
      ? String(value)
      : `${value < 0 ? "-" : ""}.inf`;

/** Single quotes fold line breaks into spaces and cannot escape, so those values use double quotes. */
const encode = (value: Scalar, style: Yaml.Scalar.Type | undefined) => {
  if (typeof value === "number") return encodeNumber(value);
  if (typeof value === "boolean") return scalarText(value);
  if (style === "QUOTE_SINGLE" && !hasControl(value)) {
    return `'${Str.replaceAll("'", "''")(value)}'`;
  }
  return style === "PLAIN" && plainSafe(value) ? value : quoted(value);
};

const encodeKey = (key: string) => (plainSafe(key) ? key : quoted(key));

const isEmpty = (node: Node) =>
  node === null || (Yaml.isScalar(node) && node.value === null && node.source === "");

const columnOf = (text: string, offset: number) =>
  offset - (Option.getOrElse(Str.lastIndexOf("\n")(Str.slice(0, offset)(text)), () => -1) + 1);

const lineAfter = (text: string, offset: number) => {
  if (offset > 0 && text[offset - 1] === "\n") return offset;
  const newline = Option.getOrUndefined(Str.indexOf("\n")(Str.slice(offset)(text)));
  return newline === undefined ? text.length : offset + newline + 1;
};

const startOf = (node: Node) => (Yaml.isNode(node) ? node.range?.[0] : undefined);
const endOf = (node: Node) => (Yaml.isNode(node) ? node.range?.[1] : undefined);

interface Owner {
  readonly pair: Yaml.Pair<unknown, unknown>;
  readonly column: number;
}

interface Slot {
  readonly at: number;
  readonly indent: number;
  readonly step: number;
}

type Walk =
  | { readonly _tag: "found"; readonly pair: Yaml.Pair<unknown, unknown> }
  | ({ readonly _tag: "missing"; readonly rest: ReadonlyArray<string> } & Slot);

const emptySlot = (text: string, owner: Owner | undefined): Slot =>
  owner === undefined
    ? { at: text.length, indent: 0, step: 2 }
    : { at: lineAfter(text, endOf(owner.pair.key) ?? 0), indent: owner.column + 2, step: 2 };

const mapSlot = (text: string, map: Yaml.YAMLMap<unknown, unknown>, owner: Owner | undefined) => {
  const indent = columnOf(text, startOf(map.items[0]?.key) ?? 0);
  const last = map.items.at(-1);
  const end = endOf(last?.value) ?? endOf(last?.key) ?? text.length;
  const step = owner === undefined || indent <= owner.column ? 2 : indent - owner.column;
  return { at: lineAfter(text, end), indent, step };
};

const mapOf = (
  node: Node,
  parent: string,
): Result.Result<Yaml.YAMLMap<unknown, unknown>, string> => {
  if (!Yaml.isMap(node)) {
    return Result.fail(`${parent === "" ? "the document" : parent} is not a mapping`);
  }
  return node.flow === true ? Result.fail(`${parent} is a flow mapping`) : Result.succeed(node);
};

const walk = (
  text: string,
  document: Yaml.Document.Parsed | undefined,
  path: ReadonlyArray<string>,
): Result.Result<Walk, string> => {
  let node: Node = document?.contents ?? null;
  let owner: Owner | undefined;
  for (const [depth, part] of path.entries()) {
    const rest = Arr.drop(path, depth);
    if (isEmpty(node)) return Result.succeed({ _tag: "missing", rest, ...emptySlot(text, owner) });
    const map = mapOf(node, Arr.join(Arr.take(path, depth), "."));
    if (Result.isFailure(map)) return Result.fail(map.failure);
    const slot = mapSlot(text, map.success, owner);
    const pair = Arr.findLast(
      map.success.items,
      (item) => Yaml.isScalar(item.key) && String(item.key.value) === part,
    );
    if (Option.isNone(pair)) return Result.succeed({ _tag: "missing", rest, ...slot });
    if (depth === path.length - 1) return Result.succeed({ _tag: "found", pair: pair.value });
    owner = { pair: pair.value, column: slot.indent };
    node = pair.value.value;
  }
  return Result.fail("key path is empty");
};

const located = (text: string, key: string) =>
  Result.flatMap(documentOf(text), (document) => walk(text, document, pathOf(key)));

/** Returns the leaf scalar, rejecting collections, aliases, and block scalars (`|`, `>`). */
const scalarOf = (pair: Yaml.Pair<unknown, unknown>, key: string) => {
  const node = pair.value;
  return Yaml.isScalar(node) &&
    node.range !== undefined &&
    node.range !== null &&
    node.type !== "BLOCK_LITERAL" &&
    node.type !== "BLOCK_FOLDED"
    ? Result.succeed({ node, start: node.range[0], end: node.range[1] })
    : Result.fail(`${key} is not a scalar`);
};

const insert = (text: string, at: number, lines: ReadonlyArray<string>) => {
  const eol = eolOf(text);
  const lead = at === text.length && text !== "" && !Str.endsWith("\n")(text) ? eol : "";
  return `${Str.slice(0, at)(text)}${lead}${Arr.join(lines, eol)}${eol}${Str.slice(at)(text)}`;
};

export const codec: Codec = {
  flat: false,
  set: (text, key, value) =>
    Result.flatMap(located(text, key), (walked) => {
      if (walked._tag === "missing") {
        const added = Arr.map(walked.rest, (part, offset) => {
          const pad = Str.repeat(walked.indent + offset * walked.step)(" ");
          return offset === walked.rest.length - 1
            ? `${pad}${encodeKey(part)}: ${encode(value, "PLAIN")}`
            : `${pad}${encodeKey(part)}:`;
        });
        return Result.succeed(insert(text, walked.at, added));
      }
      return Result.map(scalarOf(walked.pair, key), ({ node, start, end }) => {
        const before = text[start - 1] === ":" ? " " : "";
        const after = text[end] === "#" ? " " : "";
        const encoded = encode(value, node.source === "" ? "PLAIN" : node.type);
        return `${Str.slice(0, start)(text)}${before}${encoded}${after}${Str.slice(end)(text)}`;
      });
    }),
  get: (text, key) =>
    Result.flatMap(located(text, key), (walked) => {
      if (walked._tag === "missing") return Result.succeed(undefined);
      return Result.map(scalarOf(walked.pair, key), ({ node }) => textOf(node.value));
    }),
  readings: (text) =>
    Result.flatMap(documentOf(text), () =>
      Result.all(
        Arr.map(VERSIONS, (version) =>
          Result.flatMap(
            attempt(() => Yaml.parseDocument(text, { version })),
            (document) =>
              document.errors.length > 0
                ? Result.fail(document.errors[0]?.message ?? "")
                : attempt((): unknown => document.toJS({ maxAliasCount: 100 })),
          ),
        ),
      ),
    ),
};
