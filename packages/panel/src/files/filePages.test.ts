import { assert, describe, it } from "@effect/vitest";

import {
  characterStart,
  decodePageText,
  looksBinary,
  PAGE_BYTES,
  pageOf,
  pagesOver,
  spanAround,
  wholeCharactersEnd,
} from "./filePages.ts";

const bytesOf = (text: string) => new TextEncoder().encode(text);

const page = (length: number) => ({ start: 0, end: length, text: "x".repeat(length), lines: 0 });

describe("filePages", () => {
  it("cuts a page to whole lines, except at the ends of the file", () => {
    const middle = pageOf({ bytes: bytesOf("tail\none\ntwo\nhe"), start: 10, size: 100 });
    assert.deepStrictEqual(middle, { start: 15, end: 23, text: "one\ntwo\n", lines: 2 });
    const whole = pageOf({ bytes: bytesOf("one\ntwo"), start: 0, size: 7 });
    assert.deepStrictEqual(whole, { start: 0, end: 7, text: "one\ntwo", lines: 1 });
  });

  it("continues exactly where the page before ended", () => {
    const next = pageOf(
      { bytes: bytesOf("one\ntwo\nth"), start: 40, size: 99 },
      { wholeStart: true },
    );
    assert.deepInclude(next, { start: 40, end: 48, text: "one\ntwo\n" });
  });

  it("keeps the byte someone jumped to when its line is the longest", () => {
    const found = pageOf({ bytes: bytesOf("a\nbbbbbbbbbb"), start: 5, size: 99 }, { keep: 6 });
    assert.isAtLeast(found.end, 5 + 6);
    assert.strictEqual(found.text, "bbbbbbbbbb");
  });

  it("does not split a character", () => {
    const bytes = bytesOf("é€🎮");
    assert.strictEqual(characterStart(bytes, 1), 2);
    assert.strictEqual(wholeCharactersEnd(bytes.subarray(0, 7)), 5);
    assert.strictEqual(wholeCharactersEnd(bytes), bytes.length);
  });

  it("shows log text without its colors and with one kind of line break", () => {
    const escape = String.fromCodePoint(0x1b);
    assert.strictEqual(decodePageText(bytesOf(`${escape}[32mok${escape}[0m\r\nnext`)), "ok\nnext");
  });

  it("tells binary from text by the first bytes", () => {
    assert.isTrue(looksBinary(new Uint8Array([1, 0, 2])));
    assert.isFalse(looksBinary(bytesOf("text")));
  });

  it("reads around a target within the file", () => {
    assert.deepStrictEqual(spanAround(0, 10 * PAGE_BYTES), { from: 0, to: PAGE_BYTES });
    assert.deepStrictEqual(spanAround(10 * PAGE_BYTES, 10 * PAGE_BYTES), {
      from: 9 * PAGE_BYTES,
      to: 10 * PAGE_BYTES,
    });
    assert.deepStrictEqual(spanAround(5, 10), { from: 0, to: 10 });
  });

  it("drops far pages once the window is full, and never the last one", () => {
    assert.strictEqual(pagesOver([page(10), page(10)], "start"), 0);
    const large = 3 * 1024 * 1024;
    assert.strictEqual(pagesOver([page(large), page(large), page(10)], "start"), 1);
    assert.strictEqual(pagesOver([page(2 * large)], "end"), 0);
  });
});
