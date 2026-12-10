import { describe, expect, it } from "vitest";

import * as CpuSet from "./CpuSet.ts";

describe("CpuSet.format", () => {
  it("joins runs into ranges, as the kernel writes a cpulist", () => {
    expect(CpuSet.format([0, 1, 4, 5, 6, 7])).toBe("0-1,4-7");
    expect(CpuSet.format([6, 0, 2, 1, 3, 3])).toBe("0-3,6");
    expect(CpuSet.format([5])).toBe("5");
    expect(CpuSet.format([0, 2, 4])).toBe("0,2,4");
    expect(CpuSet.format([])).toBe("");
  });
});

describe("CpuSet.parse", () => {
  it("reads lists and ranges into sorted, distinct indices", () => {
    expect(CpuSet.parse("0,1,4-7")).toEqual({ ok: true, cores: [0, 1, 4, 5, 6, 7] });
    expect(CpuSet.parse(" 7, 3-4 ,3")).toEqual({ ok: true, cores: [3, 4, 7] });
    expect(CpuSet.parse(CpuSet.format([0, 1, 2, 9]))).toEqual({ ok: true, cores: [0, 1, 2, 9] });
  });

  it("refuses what is not a core set", () => {
    for (const bad of ["", ",", "a", "1-", "-3", "4-2", "1-2-3", "1.5", "4096", "0-4095"]) {
      expect(CpuSet.parse(bad).ok, bad).toBe(false);
    }
  });
});
