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
    // `İ` lowercases to three bytes: it stays as it is, and every other letter still folds.
    const mixed = found(scan(bytesOf("İ ÄBC\nÄbc\n"), { query: "äbc" }));
    assert.deepStrictEqual(
      mixed.matches.map((match) => match.line),
      [1, 2],
    );
  });

  it("folds the query as it folds the file, each character in place", () => {
    // `İ` grows by a byte lowercased and `ẞ` shrinks by one: together they kept the length.
    const [x] = found(scan(bytesOf("İXẞ\n"), { query: "x" })).matches;
    assert.deepInclude(x, { offset: 2, text: "İXẞ", from: 1, to: 2 });
    const [dotted] = found(scan(bytesOf("İ\n"), { query: "İ" })).matches;
    assert.deepInclude(dotted, { offset: 0, text: "İ", from: 0, to: 1 });
    // The Kelvin sign lowercases to an ASCII `k`, two bytes shorter: it matches only itself.
    const kelvin = bytesOf("2 \u212a, 3 k, 4 K\n");
    assert.deepStrictEqual(
      found(scan(kelvin, { query: "k" })).matches.map((match) => match.offset),
      [9, 14],
    );
    assert.deepStrictEqual(
      found(scan(kelvin, { query: "\u212a" })).matches.map((match) => match.offset),
      [2],
    );
    // `Σ` folds alike wherever it is in a word, in the query and the file.
    const sigma = found(scan(bytesOf("ΟΔΟΣ οδος\n"), { query: "οδοσ" })).matches;
    assert.deepStrictEqual(
      sigma.map((match) => match.offset),
      [0],
    );
    // Bytes not UTF-8 stay as they are, and the letters around them still fold.
    const broken = Uint8Array.from([0xff, 0x41, 0xc3, 0x0a, 0xe2, 0x82, 0x41, 0x0a]);
    assert.deepStrictEqual(
      found(scan(broken, { query: "a" })).matches.map((match) => match.offset),
      [1, 6],
    );
  });

  it("holds back a bounded tail of bytes that are not UTF-8", () => {
    const scanner = new Scanner({ query: "x", caseSensitive: false, limit: 10 });
    const junk = new Uint8Array(SEGMENT_BYTES).fill(0x80);
    for (let chunk = 0; chunk < 5; chunk += 1) {
      scanner.push(junk);
      assert.isAtMost(scanner.held, SEGMENT_BYTES + 120 + 4);
    }
    scanner.push(new Uint8Array(17).fill(0x80));
    assert.isAtMost(scanner.held, 120 + 17 + 4);
    assert.deepStrictEqual(scanner.finish(), { _tag: "searched", matches: [], truncated: false });
  });

  it("knows every character a whole string lowercases otherwise than one at a time", () => {
    // The search lists them below U+20000: none past it has a lowercase.
    for (let point = 0x2_0000; point <= 0x10_ffff; point += 1) {
      const char = String.fromCodePoint(point);
      if (char.toLowerCase() !== char) assert.fail(`U+${point.toString(16)} has a lowercase`);
    }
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

  it.effect(
    "handles thousands of distinct non-cased Unicode characters with Σ without growing memory",
    () =>
      Effect.gen(function* () {
        const unique = Array.from({ length: 4000 }, (_, i) =>
          String.fromCodePoint(0x4e00 + i),
        ).join("");
        const line = `${unique}Σ HIT\n`;
        const result = yield* search(Stream.succeed(bytesOf(line)), {
          query: "hit",
          caseSensitive: false,
          limit: 5,
        });
        assert.strictEqual(result._tag, "searched");
        if (result._tag !== "searched") return;
        assert.lengthOf(result.matches, 1);
        assert.strictEqual(result.matches[0]?.offset, bytesOf(`${unique}Σ `).length);
      }),
  );
});
