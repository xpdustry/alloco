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

describe("Ownership.remapUid and remapGid", () => {
  it("shifts a container id by the user namespace offset", () => {
    expect(Ownership.remapUid(Ownership.containerUid(1000), 100_000)).toBe(101_000);
    expect(Ownership.remapGid(Ownership.containerGid(0), 0)).toBe(0);
  });

  it("refuses an offset that is not an id or a result past the id space", () => {
    const uid = Ownership.containerUid(1000);
    const gid = Ownership.containerGid(1000);
    expect(() => Ownership.remapUid(uid, -1)).toThrow(RangeError);
    expect(() => Ownership.remapGid(gid, 0.5)).toThrow(RangeError);
    expect(() => Ownership.remapUid(uid, 0xffff_fffe)).toThrow(RangeError);
    expect(() => Ownership.remapGid(gid, 0xffff_fffe)).toThrow(RangeError);
  });
});

describe("Ownership.isUsernsOffset", () => {
  it("takes an offset only when its whole remap range fits the id space", () => {
    for (const offset of [0, 100_000, 231_072, 0xffff_fffe - 65_535]) {
      expect(Ownership.isUsernsOffset(offset), String(offset)).toBe(true);
    }
    for (const offset of [-1, 1.5, 0xffff_fffe - 65_534, 0xffff_fffe, 2 ** 32]) {
      expect(Ownership.isUsernsOffset(offset), String(offset)).toBe(false);
    }
  });
});
