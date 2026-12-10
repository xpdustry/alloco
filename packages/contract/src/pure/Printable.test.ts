import { assert, describe, it } from "vitest";

import * as Printable from "./Printable.ts";

describe("pure/Printable", () => {
  it("leaves printable text as it is", () => {
    for (const text of [
      "",
      "alloco-verify=0123456789abcdef",
      "v=spf1 include:_spf.example.com ~all",
      'quoted "value" with \\ backslash and \\u{1b} spelled out',
      "héllo wörld, 日本語, 🙂",
    ]) {
      assert.strictEqual(Printable.escape(text), text);
    }
  });

  it("spells out every character that would steer a terminal instead of showing on it", () => {
    const steering = [
      // C0, with the escape that starts a control sequence, and DEL.
      ["\u0000", "\\u{0}"],
      ["\u0007", "\\u{7}"],
      ["\b", "\\u{8}"],
      ["\t", "\\u{9}"],
      ["\n", "\\u{a}"],
      ["\r", "\\u{d}"],
      ["\u001b[2J", "\\u{1b}[2J"],
      ["\u007f", "\\u{7f}"],
      // C1, where one character is a whole introducer.
      ["\u0085", "\\u{85}"],
      ["\u009b31m", "\\u{9b}31m"],
      ["\u009d0;title\u009c", "\\u{9d}0;title\\u{9c}"],
      // Characters that reorder the text around them, or hide in it.
      ["\u202e", "\\u{202e}"],
      ["\u202a\u202b\u202c\u202d", "\\u{202a}\\u{202b}\\u{202c}\\u{202d}"],
      ["\u2066\u2067\u2068\u2069", "\\u{2066}\\u{2067}\\u{2068}\\u{2069}"],
      ["\u200e\u200f\u061c", "\\u{200e}\\u{200f}\\u{61c}"],
      ["\u200b\u200c\u200d\u2060\ufeff", "\\u{200b}\\u{200c}\\u{200d}\\u{2060}\\u{feff}"],
      ["\u00ad", "\\u{ad}"],
      ["\u2028\u2029", "\\u{2028}\\u{2029}"],
      ["\u{e0041}", "\\u{e0041}"],
      // Half of a surrogate pair is no character at all.
      ["\ud800", "\\u{d800}"],
    ] as const;
    for (const [raw, shown] of steering) {
      assert.strictEqual(Printable.escape(`a${raw}b`), `a${shown}b`);
    }
  });

  it("changes nothing it has already escaped", () => {
    const once = Printable.escape("ok\u001b[31m\u202egnp.exe");
    assert.strictEqual(once, "ok\\u{1b}[31m\\u{202e}gnp.exe");
    assert.strictEqual(Printable.escape(once), once);
  });
});
