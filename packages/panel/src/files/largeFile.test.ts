import { describe, expect, it } from "vitest";

import {
  charStart,
  countLines,
  decode,
  headCut,
  looksBinary,
  MAX_WINDOW_CHARS,
  overflowOf,
  PAGE_BYTES,
  pageAround,
  tailCut,
  tailCutAfter,
  wholeCharsEnd,
} from "./largeFile.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("largeFile", () => {
  it("starts a page from inside the file on its first whole line before the target", () => {
    const page = bytes("ail of a line\nfirst\nsecond\n");
    expect(headCut(page)).toBe(14);
    // The target is in the cut line itself: start on a character, so it stays in the window.
    expect(headCut(page, 5)).toBe(0);
    // One long line, cut inside a character: start on the next one.
    const mid = bytes("ééé").subarray(1);
    expect(headCut(mid)).toBe(1);
    expect(decode(mid.subarray(headCut(mid)))).toBe("éé");
    // Its only newline is its last byte: cutting there would leave nothing, and read no further.
    expect(headCut(bytes("end of a long line\n"))).toBe(0);
    expect(headCut(bytes("end of a long line\n"), 5)).toBe(0);
    // Bytes that are not UTF-8 start nowhere: the page is kept, not skipped to its end.
    expect(headCut(new Uint8Array(64).fill(0x80))).toBe(0);
  });

  it("ends a page read around a target after the target, even inside its last line", () => {
    const page = bytes("one\ntwo\nthree and the target in a long last li");
    expect(tailCutAfter(page, 2)).toBe(8);
    expect(tailCutAfter(page, 20)).toBe(page.length);
    // Never between a CR and the LF the next page starts with.
    expect(tailCut(bytes("a long line\r"))).toBe(11);
  });

  it("measures text as the editor holds it, every line break a `\\n`", () => {
    expect(decode(bytes("one\r\ntwo\rthree\n"))).toBe("one\ntwo\nthree\n");
    expect(countLines(decode(bytes("a\r\nb\r\n")))).toBe(2);
  });

  it("ends a page after its last whole line, or on a character within one long line", () => {
    expect(tailCut(bytes("one\ntwo\nthr"))).toBe(8);
    const long = bytes("aé€😀");
    for (let cut = 1; cut <= long.length; cut += 1) {
      const end = tailCut(long.subarray(0, cut));
      expect(decode(long.subarray(0, end))).not.toContain("�");
      expect(end).toBeGreaterThan(0);
    }
    expect(wholeCharsEnd(long.subarray(0, 2))).toBe(1);
    expect(wholeCharsEnd(long)).toBe(long.length);
    expect(charStart(long, 2)).toBe(3);
  });

  it("centres a page on its target, within the file", () => {
    expect(pageAround(0, 10 * PAGE_BYTES)).toEqual({ from: 0, to: PAGE_BYTES });
    expect(pageAround(5 * PAGE_BYTES, 10 * PAGE_BYTES)).toEqual({
      from: 4.5 * PAGE_BYTES,
      to: 5.5 * PAGE_BYTES,
    });
    expect(pageAround(10 * PAGE_BYTES - 1, 10 * PAGE_BYTES)).toEqual({
      from: 9 * PAGE_BYTES,
      to: 10 * PAGE_BYTES,
    });
    expect(pageAround(100, 300)).toEqual({ from: 0, to: 300 });
  });

  it("drops pages from the far side past the window, never the last one", () => {
    const page = (chars: number, lines = 1) => ({ start: 0, end: 0, chars, lines });
    const half = MAX_WINDOW_CHARS / 2;
    expect(overflowOf([page(half), page(half)], "start")).toEqual({ count: 0, chars: 0, lines: 0 });
    expect(overflowOf([page(half, 3), page(half, 5), page(half, 7)], "start")).toEqual({
      count: 1,
      chars: half,
      lines: 3,
    });
    expect(overflowOf([page(half, 3), page(half, 5), page(half, 7)], "end")).toEqual({
      count: 1,
      chars: half,
      lines: 7,
    });
    expect(overflowOf([page(MAX_WINDOW_CHARS * 2)], "start").count).toBe(0);
  });

  it("tells binary by a NUL among the first bytes, and shows logs without their colours", () => {
    expect(looksBinary(Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x00]))).toBe(true);
    expect(looksBinary(bytes("plain text\n"))).toBe(false);
    expect(decode(bytes("\u001b[31mERROR\u001b[0m disk full\n"))).toBe("ERROR disk full\n");
    expect(countLines("a\nb\nc")).toBe(2);
  });
});
