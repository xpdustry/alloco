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
  it("reads lists and ranges into sorted indices", () => {
    expect(CpuSet.parse("0,1,4-7")).toEqual({ ok: true, cores: [0, 1, 4, 5, 6, 7] });
    expect(CpuSet.parse(" 7, 3-4 ")).toEqual({ ok: true, cores: [3, 4, 7] });
    expect(CpuSet.parse(CpuSet.format([0, 1, 2, 9]))).toEqual({ ok: true, cores: [0, 1, 2, 9] });
  });

  it("refuses a core named twice, alone or inside overlapping ranges", () => {
    for (const repeated of ["0,1,1", "0-3,2", "0-3,3-5", " 7, 3-4 ,3"]) {
      expect(CpuSet.parse(repeated), repeated).toMatchObject({ ok: false });
    }
    expect(CpuSet.parse("0,1,1")).toEqual({ ok: false, reason: "core 1 is named more than once" });
  });

  it("caps pins, but not a kernel cpulist", () => {
    expect(CpuSet.parse("0-256").ok).toBe(false);
    expect(CpuSet.parseList("0-511")).toMatchObject({ ok: true });
    expect(CpuSet.parseList("0-1,3\n".trim())).toEqual({ ok: true, cores: [0, 1, 3] });
  });

  it("refuses what is not a core set", () => {
    for (const bad of ["", ",", "a", "1-", "-3", "4-2", "1-2-3", "1.5", "4096", "0-4095"]) {
      expect(CpuSet.parse(bad).ok, bad).toBe(false);
    }
  });
});
