import { describe, expect, it } from "vitest";

import { codeFromHash } from "./setup.ts";

describe("a setup link", () => {
  it("carries its code in the fragment", () => {
    expect(codeFromHash("#code=boot.abc")).toBe("boot.abc");
    expect(codeFromHash("code=boot.abc&x=1")).toBe("boot.abc");
    expect(codeFromHash("#code=%20boot.abc%20")).toBe("boot.abc");
  });

  it("carries none without a code", () => {
    expect(codeFromHash("")).toBe("");
    expect(codeFromHash("#")).toBe("");
    expect(codeFromHash("#code=")).toBe("");
    expect(codeFromHash("#other=1")).toBe("");
  });
});
