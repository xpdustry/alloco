import { describe, expect, it } from "vitest";

import * as FileMode from "./FileMode.ts";

describe("FileMode.fromStat", () => {
  it("refuses negative, fractional, non-finite and out-of-range values", () => {
    for (const bad of [-1, 420.9, Number.NaN, Number.POSITIVE_INFINITY, 0o200000]) {
      expect(() => FileMode.fromStat(bad), String(bad)).toThrow(RangeError);
    }
  });
});

describe("FileMode.parseOctal", () => {
  it("refuses anything else, including bare numbers", () => {
    for (const input of [
      "644",
      "420",
      "0o644",
      "1777",
      "4755",
      "0800",
      " 0644",
      "0644 ",
      "",
      "00644",
      644,
      0o644,
      null,
      undefined,
    ]) {
      expect(FileMode.parseOctal(input), String(input)).toBeUndefined();
    }
  });
});

describe("TmpfsMode", () => {
  it("parses four octal digits, the first only sticky, refusing bare numbers", () => {
    expect(FileMode.parseTmpfsOctal("1777")).toBe(0o1777);
    expect(FileMode.parseTmpfsOctal("0755")).toBe(0o755);
    for (const input of [
      "2775",
      "4755",
      "777",
      "01777",
      "1778",
      " 1777",
      1777,
      0o1777,
      755,
      null,
      undefined,
    ]) {
      expect(FileMode.parseTmpfsOctal(input), String(input)).toBeUndefined();
    }
    const parsed = FileMode.parseTmpfsOctal("1777");
    expect(parsed === undefined ? undefined : FileMode.tmpfsToOctal(parsed)).toBe("1777");
  });
});

describe("FileMode.isPrivate", () => {
  it("passes only modes that grant group and others nothing", () => {
    expect(FileMode.isPrivate(0o100600)).toBe(true);
    expect(FileMode.isPrivate(0o40700)).toBe(true);
    expect(FileMode.isPrivate(0o100640)).toBe(false);
    expect(FileMode.isPrivate(0o40701)).toBe(false);
  });

  it("refuses what is not a stat mode", () => {
    for (const bad of [-1, 1.5, Number.NaN, 0o200000]) {
      expect(() => FileMode.isPrivate(bad), String(bad)).toThrow(RangeError);
    }
  });
});
