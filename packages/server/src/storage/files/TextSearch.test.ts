import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { type Options, PIECE_BYTES, search } from "./TextSearch.ts";

/** Searches `content`, cut at `cuts` as a stream might cut it. */
const searchIn = (
  content: string | Uint8Array,
  options: Partial<Options>,
  cuts: ReadonlyArray<number> = [],
) => {
  const bytes = Buffer.from(content);
  const bounds = [0, ...cuts.toSorted((a, b) => a - b), bytes.length];
  const chunks = bounds.slice(1).map((end, index) => bytes.subarray(bounds[index], end));
  return search(Stream.fromIterable(chunks), {
    query: "",
    caseSensitive: false,
    limit: 500,
    ...options,
  });
};

describe("TextSearch", () => {
  it.effect.each([
    {
      finds: "every match with its line, byte offset and text",
      content: "alpha\nBeta ERROR one\r\nno\nError twice: error\né error\n",
      options: { query: "error" },
      matches: [
        [2, 11, "Beta ERROR one"],
        [4, 25, "Error twice: error"],
        [4, 38, "Error twice: error"],
        [5, 47, "é error"],
      ],
    },
    {
      finds: "the exact case if asked",
      content: "Error error",
      options: { query: "error", caseSensitive: true },
      matches: [[1, 6, "Error error"]],
    },
    {
      finds: "letters beyond ASCII in either case",
      content: "Привет МИР\nÉcole",
      options: { query: "мир" },
      matches: [[1, 13, "Привет МИР"]],
    },
    {
      finds: "what looks like a pattern as text",
      content: "abc\na.c (x)*",
      options: { query: "a.c (x)*" },
      matches: [[2, 4, "a.c (x)*"]],
    },
    {
      finds: "a match in coloured output, without the colours",
      content: "\u001B[31m[ERROR]\u001B[0m disk full\r\n",
      options: { query: "disk" },
      matches: [[1, 17, "[ERROR] disk full"]],
    },
    { finds: "nothing in an empty file", content: "", options: { query: "a" }, matches: [] },
  ])("finds $finds", ({ content, matches, options }) =>
    Effect.gen(function* () {
      const found = yield* searchIn(content, options);
      assert.deepStrictEqual(
        found.matches.map(({ line, offset, text }) => [line, offset, text]),
        [...matches],
      );
      for (const { from, text, to } of found.matches) {
        assert.strictEqual(text.slice(from, to).toLowerCase(), options.query.toLowerCase());
      }
    }),
  );

  it.effect("shows only the text around a match in a huge line", () =>
    Effect.gen(function* () {
      const line = `${"é".repeat(PIECE_BYTES * 2)}NEEDLE${"ü".repeat(PIECE_BYTES)}`;
      const at = PIECE_BYTES * 4;
      for (const cuts of [[], [at + 5 + 3], [at + 1, at + 5 + 5], [PIECE_BYTES + 6]]) {
        const found = yield* searchIn(`head\n${line}\nNEEDLE at last`, { query: "needle" }, cuts);
        const [long, short] = found.matches;
        assert.lengthOf(found.matches, 2);
        assert.deepInclude(long, { line: 2, offset: at + 5, clippedBefore: true });
        assert.isTrue(long?.clippedAfter);
        assert.isAtMost(long?.text.length ?? Infinity, 480);
        assert.strictEqual(long?.text.slice(long.from, long.to), "NEEDLE");
        assert.deepInclude(short, {
          line: 3,
          text: "NEEDLE at last",
          clippedBefore: false,
          clippedAfter: false,
        });
      }
    }),
  );

  it.effect("stops at the limit, reading no further, and says if more follow", () =>
    Effect.gen(function* () {
      const exact = yield* searchIn("hit\nhit\nhit\n", { query: "hit", limit: 3 });
      assert.isFalse(exact.truncated);
      let pulled = 0;
      const chunks = Stream.fromIterable(Array.from({ length: 100 }, () => "hit\n")).pipe(
        Stream.tap(() => Effect.sync(() => (pulled += 1))),
        Stream.rechunk(1),
        Stream.encodeText,
      );
      const cut = yield* search(chunks, { query: "hit", caseSensitive: true, limit: 5 });
      assert.deepStrictEqual([cut.matches.length, cut.truncated], [5, true]);
      assert.isBelow(pulled, 10);
    }),
  );

  it.effect("tells a binary file", () =>
    Effect.gen(function* () {
      const found = yield* searchIn(Uint8Array.of(0x61, 0, 0x61), { query: "a" });
      assert.isTrue(found.isBinary);
    }),
  );

  it.effect.prop(
    "finds the same matches however the file is cut",
    {
      parts: Schema.Array(
        Schema.Literals(["a", "B", "ab", "\n", "é", "€", " ", "\r\n", "x".repeat(70_000)]),
      ).check(Schema.isMaxLength(40)),
      query: Schema.Literals(["ab", "a", "ba", "aba", "€a", "x a"]),
      cuts: Schema.Array(
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 ** 31 - 1 })),
      ).check(Schema.isMaxLength(6)),
    },
    Effect.fnUntraced(function* ({ parts, query, cuts }) {
      const text = parts.join("");
      const bytes = Buffer.from(text.toLowerCase());
      const expected: Array<ReadonlyArray<number>> = [];
      let at = bytes.indexOf(query);
      while (at !== -1) {
        expected.push([bytes.subarray(0, at).filter((byte) => byte === 10).length + 1, at]);
        at = bytes.indexOf(query, at + Buffer.byteLength(query));
      }
      const places = cuts.map((cut) => cut % (bytes.length + 1));
      const { matches } = yield* searchIn(text, { query }, places);
      assert.deepStrictEqual(
        matches.map(({ line, offset }) => [line, offset]),
        expected.slice(0, 500),
      );
    }),
    { arbitrary: { runs: 200, size: 40, seed: 1 } },
  );
});
