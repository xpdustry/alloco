import { assert, describe, it } from "@effect/vitest";

import { mobileTypingKeysFor } from "./MobileTypingKeysBar.ts";

const ALWAYS = ["{", "}", "[", "]", "=", ":", '"', "/", "-", "_"];

describe("mobileTypingKeysFor", () => {
  it("puts the keys a format uses most first", () => {
    assert.strictEqual(mobileTypingKeysFor("/data/server.properties")[0], "=");
    assert.strictEqual(mobileTypingKeysFor("/data/config.yml")[0], ":");
    assert.strictEqual(mobileTypingKeysFor("/data/ops.json")[0], "{");
  });

  it.each(["config.yml", "Main.java", "notes"])("offers every common key once for %s", (file) => {
    const keys = mobileTypingKeysFor(file);
    assert.includeMembers([...keys], ALWAYS);
    assert.strictEqual(new Set(keys).size, keys.length);
  });
});
