import { describe, expect, it } from "vitest";

import { BY_ID, receiverOf } from "./shares.ts";

describe("shares", () => {
  it("takes a typed organisation ID, long or short", () => {
    for (const typed of ["org_01h455vb4pex5vsknk084sn02q", " org_k7m4t9 ", "org_k7m4t9k7m4t9"]) {
      expect(receiverOf([], BY_ID, typed, new Set()).receiver).toBe(typed.trim());
    }
    for (const typed of ["org_k7m4t", "prj_k7m4t9", "org_K7M4T9"]) {
      expect(receiverOf([], BY_ID, typed, new Set()).receiver).toBeNull();
    }
  });
});
