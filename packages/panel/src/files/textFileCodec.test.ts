import { assert, describe, it } from "@effect/vitest";

import { decodeTextFile, encodeTextFile } from "./textFileCodec.ts";

const bytesOf = (text: string) => new TextEncoder().encode(text);

const reasonOf = (bytes: Uint8Array<ArrayBuffer>) => {
  const content = decodeTextFile(bytes);
  return content.kind === "opaque" ? content.reason : null;
};

describe("textFileCodec", () => {
  it.each([
    ["Unix line endings", "a\nb\n"],
    ["Windows line endings", "a\r\nb\r\n"],
    ["a byte order mark", "\uFEFFa\nb"],
    ["a byte order mark and Windows line endings", "\uFEFFa\r\nb"],
    ["no line break", "motd: héllo 🎮"],
    ["nothing", ""],
  ])("writes back the same bytes for a file with %s", (_, text) => {
    const content = decodeTextFile(bytesOf(text));
    assert(content.kind === "text");
    assert.notInclude(content.text, "\r");
    assert.notInclude(content.text, "\uFEFF");
    assert.deepStrictEqual(encodeTextFile(content, content.text), bytesOf(text));
  });

  it("refuses what an edit would corrupt", () => {
    assert.include(reasonOf(new Uint8Array([0x61, 0xff, 0x62])), "not valid UTF-8");
    assert.include(reasonOf(new Uint8Array([0xc3])), "not valid UTF-8");
    assert.include(reasonOf(bytesOf("a\u0000b")), "binary");
    assert.include(reasonOf(bytesOf("a\r\nb\n")), "mixed line endings");
    assert.include(reasonOf(bytesOf("a\rb")), "mixed line endings");
  });
});
