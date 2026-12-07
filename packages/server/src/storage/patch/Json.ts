import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Str from "effect/String";
import * as JsoncParser from "jsonc-parser";

import { type Codec, type Scalar, scalarText } from "./Codec.ts";
import { attempt, eolOf, pathOf, quoted } from "./Text.ts";

type Node = JsoncParser.Node;

const OPTIONS: JsoncParser.ParseOptions = { allowTrailingComma: true };

const rootOf = (text: string): Result.Result<Node, string> => {
  const errors: Array<JsoncParser.ParseError> = [];
  const root = JsoncParser.parseTree(text, errors, OPTIONS);
  const [error] = errors;
  if (error !== undefined) {
    const code = JsoncParser.printParseErrorCode(error.error);
    return Result.fail(`the file is not valid JSON: ${code} at ${error.offset}`);
  }
  return root === undefined ? Result.fail("the file is empty") : Result.succeed(root);
};

type Walk =
  | { readonly _tag: "found"; readonly node: Node }
  | { readonly _tag: "missing"; readonly object: Node; readonly rest: ReadonlyArray<string> };

/** Walks objects only; duplicate keys resolve to the last value, matching `JSON.parse`. */
const walk = (
  root: Node,
  path: ReadonlyArray<string>,
  key: string,
): Result.Result<Walk, string> => {
  let node = root;
  for (const [depth, part] of path.entries()) {
    if (node.type !== "object") {
      const parent = Arr.join(Arr.take(path, depth), ".");
      return Result.fail(`${key}: ${parent === "" ? "the document" : parent} is not an object`);
    }
    const found = Arr.findLast(
      node.children ?? [],
      (property) => property.children?.[0]?.value === part,
    );
    const child = Option.getOrUndefined(found)?.children?.[1];
    if (child === undefined) {
      return Result.succeed({ _tag: "missing", object: node, rest: Arr.drop(path, depth) });
    }
    node = child;
  }
  return Result.succeed({ _tag: "found", node });
};

const located = (text: string, key: string) =>
  Result.flatMap(rootOf(text), (root) => walk(root, pathOf(key), key));

const isScalar = (node: Node) => node.type !== "object" && node.type !== "array";

const formattingOf = (text: string): JsoncParser.FormattingOptions => {
  const indent = /^(?<indent>[ \t]+)["/]/mu.exec(text)?.groups?.["indent"] ?? "  ";
  const tabs = Str.startsWith("\t")(indent);
  return { insertSpaces: !tabs, tabSize: tabs ? 4 : indent.length, eol: eolOf(text) };
};

/**
 * Inserts a member after the object's last one at the file's indent. Single-line objects stay
 * single-line; single-line empty objects expand to multiline.
 */
const insert = (text: string, object: Node, rest: ReadonlyArray<string>, value: Scalar) => {
  const slice = Str.slice(object.offset, object.offset + object.length)(text);
  const [localEdit] = JsoncParser.modify(slice, [...rest], value, {});
  if (localEdit === undefined) return text;
  const edit = { ...localEdit, offset: object.offset + localEdit.offset };
  const next = JsoncParser.applyEdits(text, [edit]);
  const emptyInline = (object.children ?? []).length === 0 && !Str.includes("\n")(slice);
  const inline = !emptyInline && !Str.includes("\n")(Str.slice(object.offset, edit.offset)(text));
  const range = emptyInline
    ? { offset: object.offset, length: object.length + edit.content.length }
    : { offset: edit.offset, length: edit.content.length };
  const layout = JsoncParser.format(next, range, { ...formattingOf(text), keepLines: inline });
  return JsoncParser.applyEdits(next, layout);
};

export const codec: Codec = {
  flat: false,
  set: (text, key, value) =>
    Result.flatMap(located(text, key), (walked) => {
      if (walked._tag === "missing")
        return attempt(() => insert(text, walked.object, walked.rest, value));
      const { node } = walked;
      if (!isScalar(node)) return Result.fail(`${key} is not a scalar`);
      const encoded = typeof value === "string" ? quoted(value) : scalarText(value);
      return Result.succeed(
        JsoncParser.applyEdits(text, [
          { offset: node.offset, length: node.length, content: encoded },
        ]),
      );
    }),
  get: (text, key) =>
    Result.flatMap(located(text, key), (walked) => {
      if (walked._tag === "missing") return Result.succeed(undefined);
      const { node } = walked;
      if (!isScalar(node)) return Result.fail(`${key} is not a scalar`);
      return Result.succeed(node.type === "null" ? undefined : String(node.value));
    }),
  /** Clones null-prototype objects into plain objects to match the verifier's trees. */
  readings: (text) =>
    Result.map(rootOf(text), (root): ReadonlyArray<unknown> => [
      structuredClone(JsoncParser.getNodeValue(root)),
    ]),
};
