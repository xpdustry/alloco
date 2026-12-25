import { assert, describe, it } from "@effect/vitest";

import { describeDuration, pixelScale } from "./FileMediaPreview.ts";

describe("FileMediaPreview", () => {
  it("writes a duration the way a player does", () => {
    assert.strictEqual(describeDuration(65.4), "1:05");
    assert.strictEqual(describeDuration(3725), "1:02:05");
  });

  it("enlarges an icon by a whole number, and nothing else", () => {
    assert.strictEqual(pixelScale({ width: 16, height: 16 }), 8);
    assert.strictEqual(pixelScale({ width: 64, height: 64 }), 1);
    assert.strictEqual(pixelScale({ width: 0, height: 0 }), 1);
  });
});
