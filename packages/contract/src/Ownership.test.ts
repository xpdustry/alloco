import { describe, expect, it } from "vitest";

import * as Ownership from "./Ownership.ts";

const constructors = [
  Ownership.hostUid,
  Ownership.hostGid,
  Ownership.containerUid,
  Ownership.containerGid,
] as const;

describe("Ownership ids", () => {
  it("accepts the 32-bit id space below chown's unchanged marker", () => {
    for (const make of constructors) {
      expect(make(0)).toBe(0);
      expect(make(1000)).toBe(1000);
      expect(make(0xffff_fffe)).toBe(0xffff_fffe);
    }
  });

  it("refuses negative, fractional, non-finite and out-of-range ids", () => {
    for (const make of constructors) {
      for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0xffff_ffff, 2 ** 32]) {
        expect(() => make(bad), String(bad)).toThrow(RangeError);
      }
    }
  });
});
