import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as FastCheck from "fast-check";

import { type Options, Scanner, search, SEGMENT_BYTES } from "./TextSearch.ts";

const encoder = new TextEncoder();
const bytesOf = (text: string) => encoder.encode(text);

/** Feeds `bytes` cut at `cuts`, as a stream would chunk them. */
const scan = (bytes: Uint8Array, options: Partial<Options>, cuts: ReadonlyArray<number> = []) => {
  const scanner = new Scanner({ query: "", caseSensitive: false, limit: 500, ...options });
  let from = 0;
  for (const cut of [...cuts].toSorted((a, b) => a - b)) {
    if (!scanner.push(bytes.subarray(from, cut))) return scanner.finish();
    from = cut;
  }
  scanner.push(bytes.subarray(from));
  return scanner.finish();
};

const found = (result: ReturnType<typeof scan>) => {
  if (result._tag !== "searched") return assert.fail("a binary file");
  return result;
};

/** Every non-overlapping match, from the whole file at once, as `{ line, offset }`. */
const naive = (text: string, query: string, caseSensitive: boolean) => {
  const fold = (value: string) =>
    caseSensitive ? value : value.replaceAll(/[A-Z]/gu, (char) => char.toLowerCase());
  const hay = Buffer.from(fold(text));
  const needle = Buffer.from(fold(query));
  const hits: Array<{ line: number; offset: number }> = [];
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + needle.length)) {
    hits.push({ line: hay.subarray(0, at).filter((byte) => byte === 10).length + 1, offset: at });
  }
  return hits;
};

describe("TextSearch", () => {
  it("finds every match with its line, byte offset and line", () => {
    const text = "alpha\nBeta ERROR one\r\nno\nError twice: error\né error\n";
    const result = found(scan(bytesOf(text), { query: "error" }));
    assert.deepStrictEqual(
      result.matches.map(({ line, offset, text: shown, from, to }) => ({
        line,
        offset,
        hit: shown.slice(from, to),
        shown,
      })),
      [
        { line: 2, offset: 11, hit: "ERROR", shown: "Beta ERROR one" },
        { line: 4, offset: 25, hit: "Error", shown: "Error twice: error" },
        { line: 4, offset: 38, hit: "error", shown: "Error twice: error" },
        { line: 5, offset: 47, hit: "error", shown: "é error" },
      ],
    );
    assert.isFalse(result.truncated);
    const exact = found(scan(bytesOf(text), { query: "Error", caseSensitive: true }));
    assert.deepStrictEqual(
      exact.matches.map((match) => match.offset),
      [25],
    );
  });

  it("folds case beyond ASCII where it keeps the length", () => {
    const text = "Привет МИР\nÉcole ÉCOLE\n";
    const cyrillic = found(scan(bytesOf(text), { query: "мир" }));
    assert.deepStrictEqual(
      cyrillic.matches.map((match) => [match.line, match.offset]),
      [[1, bytesOf("Привет ").length]],
    );
    const accented = found(scan(bytesOf(text), { query: "école" }));
    assert.strictEqual(accented.matches.length, 2);
    // `İ` lowercases to two code points: its line folds ASCII only, the next one still folds all.
    const mixed = found(scan(bytesOf("İ ÄBC\nÄbc\n"), { query: "äbc" }));
    assert.deepStrictEqual(
      mixed.matches.map((match) => match.line),
      [2],
    );
  });

  it("finds a match split across chunks, and lines longer than a segment", () => {
    const line = `${"x".repeat(SEGMENT_BYTES * 3)}NEEDLE${"y".repeat(SEGMENT_BYTES)}`;
    const text = `head\n${line}\nNEEDLE at last`;
    const bytes = bytesOf(text);
    const at = text.indexOf("NEEDLE");
    for (const cuts of [[], [at + 3], [at + 1, at + 5], [SEGMENT_BYTES, SEGMENT_BYTES * 2 + 7]]) {
      const result = found(scan(bytes, { query: "needle" }, cuts));
      assert.deepStrictEqual(
        result.matches.map((match) => [match.line, match.offset]),
        [
          [2, at],
          [3, text.lastIndexOf("NEEDLE")],
        ],
        `cut at ${cuts.join(",")}`,
      );
      const [long, short] = result.matches;
      // The long line shows only around its match, and says so.
      assert.isAtMost(long?.text.length ?? Infinity, 480);
      assert.strictEqual(long?.text.slice(long.from, long.to), "NEEDLE");
      assert.isTrue(long?.clippedBefore);
      assert.isTrue(long?.clippedAfter);
      assert.deepInclude(short, {
        text: "NEEDLE at last",
        clippedBefore: false,
        clippedAfter: false,
      });
    }
  });

  it("bounds an excerpt of a huge single line, cutting on characters", () => {
    const text = `${"é".repeat(100_000)}hit${"ü".repeat(100_000)}`;
    const [match] = found(scan(bytesOf(text), { query: "HIT" }, [SEGMENT_BYTES + 1])).matches;
    assert.isDefined(match);
    assert.strictEqual(match?.line, 1);
    assert.strictEqual(match?.offset, 200_000);
    assert.isAtMost(match?.text.length ?? Infinity, 480);
    assert.notInclude(match?.text, "�");
    assert.strictEqual(match?.text.slice(match.from, match.to), "hit");
  });

  it("stops at the limit, and says more follow only when one does", () => {
    const text = "hit\n".repeat(10);
    const capped = found(scan(bytesOf(text), { query: "hit", limit: 3 }));
    assert.strictEqual(capped.matches.length, 3);
    assert.isTrue(capped.truncated);
    const exact = found(scan(bytesOf("hit\n".repeat(3)), { query: "hit", limit: 3 }));
    assert.isFalse(exact.truncated);
  });

  it("leaves out terminal colours and a CR from what it shows", () => {
    const [match] = found(
      scan(bytesOf("\u001b[31m[ERROR]\u001b[0m disk full\r\n"), { query: "disk" }),
    ).matches;
    assert.deepInclude(match, { text: "[ERROR] disk full", from: 8, to: 12 });
  });

  it("finds nothing in an empty file, and refuses a binary one", () => {
    assert.deepStrictEqual(scan(new Uint8Array(0), { query: "a" }), {
      _tag: "searched",
      matches: [],
      truncated: false,
    });
    assert.deepStrictEqual(scan(Uint8Array.from([0x61, 0, 0x61]), { query: "a" }), {
      _tag: "binary",
    });
  });

  it("matches the whole-file search, however the file is chunked", () => {
    const alphabet = ["a", "B", "ab", "\n", "é", "€", " ", "AB", "\r\n", "x".repeat(70_000)];
    FastCheck.assert(
      FastCheck.property(
        FastCheck.array(FastCheck.constantFrom(...alphabet), { maxLength: 60 }),
        FastCheck.constantFrom("ab", "a", "ba", "aba", "€a", "x a"),
        FastCheck.boolean(),
        FastCheck.array(FastCheck.nat(), { maxLength: 6 }),
        (parts, query, caseSensitive, cuts) => {
          const text = parts.join("");
          const bytes = bytesOf(text);
          const result = found(
            scan(
              bytes,
              { query, caseSensitive },
              cuts.map((cut) => cut % (bytes.length + 1)),
            ),
          );
          assert.deepStrictEqual(
            result.matches.map(({ line, offset }) => ({ line, offset })),
            naive(text, query, caseSensitive).slice(0, 500),
          );
        },
      ),
      { numRuns: 300 },
    );
  });

  it.effect("reads a stream only as far as the limit needs", () =>
    Effect.gen(function* () {
      let pulled = 0;
      const chunks = Stream.fromIterable(Array.from({ length: 100 }, () => bytesOf("hit\n"))).pipe(
        Stream.tap(() => Effect.sync(() => (pulled += 1))),
      );
      const result = yield* search(chunks, { query: "hit", caseSensitive: true, limit: 5 });
      assert.strictEqual(result._tag === "searched" && result.matches.length, 5);
      assert.isBelow(pulled, 10);
    }),
  );
});
