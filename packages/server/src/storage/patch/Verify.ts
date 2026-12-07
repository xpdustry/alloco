import * as NodeUtil from "node:util";

import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Result from "effect/Result";
import * as Str from "effect/String";
import * as JsoncParser from "jsonc-parser";

import { type Codec, type Format, type Scalar, scalarText } from "./Codec.ts";
import { attempt, isTree, leafAt, pathOf, toLines } from "./Text.ts";

const withLeaf = (
  tree: unknown,
  path: ReadonlyArray<string>,
  value: unknown,
): Result.Result<unknown, void> => {
  if (tree instanceof Map && path.length === 1) {
    const next = new Map<unknown, unknown>(tree);
    next.set(path[0] ?? "", value);
    return Result.succeed(next);
  }
  const [head, ...rest] = path;
  if (head === undefined) return Result.succeed(value);
  const node = tree ?? Rec.empty<string, unknown>();
  if (!isTree(node)) return Result.failVoid;
  const existing = Rec.has(node, head) ? node[head] : undefined;
  return Result.map(withLeaf(existing, rest, value), (child) => Rec.set(node, head, child));
};

const hunkOf = (before: string, after: string) => {
  const a = toLines(before).lines;
  const b = toLines(after).lines;
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail += 1;
  }
  return { removed: a.length - head - tail, added: b.length - head - tail };
};

/** Extracts genuine JSONC comment tokens, ignoring `//` and `/*` inside quoted strings. */
const jsonComments = (text: string): ReadonlyArray<string> => {
  const found: Array<string> = [];
  JsoncParser.visit(text, {
    onComment: (offset, length) => {
      found.push(Str.slice(offset, offset + length)(text));
    },
  });
  return found;
};

const linesPreserved = (format: Format, before: string, after: string, present: boolean) => {
  const { removed, added } = hunkOf(before, after);
  if (format === "json" && !NodeUtil.isDeepStrictEqual(jsonComments(before), jsonComments(after)))
    return false;
  return present ? added <= 1 : removed <= 1;
};

/**
 * Verifies `after` with independent readers: it must parse to the same tree as `before` with only
 * `key` set to `value`, and keep every untouched line in order. Inserts may rewrite at most one
 * neighboring line (for a JSON comma or empty object); replacements rewrite the value on one line.
 */
export const verified = (
  format: Format,
  codec: Codec,
  key: string,
  value: Scalar,
  before: string,
  after: string,
): Result.Result<string, string> =>
  Result.flatMap(
    attempt((): Result.Result<string, string> => {
      const was = codec.readings(before);
      if (Result.isFailure(was)) return Result.fail(`the file does not parse: ${was.failure}`);
      const now = codec.readings(after);
      if (Result.isFailure(now)) {
        return Result.fail(`the patched file would not parse: ${now.failure}`);
      }
      const path = codec.flat ? [key] : pathOf(key);
      const leaf = codec.flat ? scalarText(value) : value;
      const exact = Arr.every(was.success, (tree, index) => {
        const expected = withLeaf(tree, path, leaf);
        return (
          Result.isSuccess(expected) &&
          NodeUtil.isDeepStrictEqual(expected.success, now.success[index])
        );
      });
      if (!exact) return Result.fail(`${key} cannot be set without changing other values`);
      const present = Option.isSome(leafAt(was.success[0], path));
      return linesPreserved(format, before, after, present)
        ? Result.succeed(after)
        : Result.fail(`${key} cannot be set without rewriting untouched lines`);
    }),
    (outcome) => outcome,
  );
