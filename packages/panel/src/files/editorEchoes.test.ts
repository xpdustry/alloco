import { assert, describe, it } from "@effect/vitest";

import { awaitEcho, NO_ECHOES, takeEcho } from "./editorEchoes.ts";

describe("editorEchoes", () => {
  it("recognizes text the editor sent, even after newer keystrokes", () => {
    const sent = ["a", "ab", "abc"].reduce(awaitEcho, NO_ECHOES);
    assert.deepStrictEqual(takeEcho(sent, "ab"), ["abc"]);
    assert.deepStrictEqual(takeEcho(["abc"], "abc"), []);
  });

  it("reports text the editor never sent", () => {
    assert.isNull(takeEcho(awaitEcho(NO_ECHOES, "a"), "from disk"));
  });

  it("forgets the oldest text", () => {
    const sent = Array.from({ length: 40 }, (_, index) => `${index}`).reduce(awaitEcho, NO_ECHOES);
    assert.lengthOf(sent, 32);
    assert.isNull(takeEcho(sent, "0"));
  });
});
