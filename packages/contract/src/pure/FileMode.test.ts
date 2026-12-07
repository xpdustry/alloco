import { describe, expect, it } from "vitest";

import * as FileMode from "./FileMode.ts";

const all = { r: true, w: true, x: true } as const;
const read = { r: true } as const;

describe("FileMode.of", () => {
  it("builds modes from named slots, unnamed bits off", () => {
    expect(FileMode.of({ owner: { r: true, w: true }, group: read, other: read })).toBe(0o644);
    expect(
      FileMode.of({ owner: all, group: { r: true, x: true }, other: { r: true, x: true } }),
    ).toBe(0o755);
    expect(FileMode.of({ owner: read })).toBe(0o400);
    expect(FileMode.of({ owner: { r: true, x: true } })).toBe(0o500);
    expect(FileMode.of({ owner: {} })).toBe(0);
    expect(FileMode.of({ owner: all, group: all, other: all })).toBe(0o777);
  });
});

describe("FileMode.fromStat", () => {
  it("keeps only the permission bits", () => {
    expect(FileMode.fromStat(0o100644)).toBe(0o644);
    expect(FileMode.fromStat(0o40755)).toBe(0o755);
    expect(FileMode.fromStat(0o2775)).toBe(0o775);
    expect(FileMode.fromStat(0o4755)).toBe(0o755);
  });

  it("refuses negative, fractional, non-finite and out-of-range values", () => {
    for (const bad of [-1, 420.9, Number.NaN, Number.POSITIVE_INFINITY, 0o200000]) {
      expect(() => FileMode.fromStat(bad), String(bad)).toThrow(RangeError);
    }
  });
});

describe("FileMode.parseOctal", () => {
  it("reads quoted four-digit octal strings", () => {
    expect(FileMode.parseOctal("0644")).toBe(0o644);
    expect(FileMode.parseOctal("0400")).toBe(0o400);
    expect(FileMode.parseOctal("0755")).toBe(0o755);
    expect(FileMode.parseOctal("0000")).toBe(0);
  });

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

describe("FileMode.toOctal and toSymbolic", () => {
  it("round-trips and spells modes like ls", () => {
    for (const input of ["0644", "0755", "0400", "0500", "0000", "0777"]) {
      const mode = FileMode.parseOctal(input);
      expect(mode === undefined ? undefined : FileMode.toOctal(mode)).toBe(input);
    }
    expect(FileMode.toSymbolic(FileMode.fromStat(0o644))).toBe("rw-r--r--");
    expect(FileMode.toSymbolic(FileMode.fromStat(0o755))).toBe("rwxr-xr-x");
    expect(FileMode.toSymbolic(FileMode.fromStat(0o500))).toBe("r-x------");
    expect(FileMode.toSymbolic(FileMode.fromStat(0))).toBe("---------");
  });
});

describe("TmpfsMode", () => {
  it("adds the sticky bit a shared tmpfs needs", () => {
    expect(FileMode.tmpfsOf({ owner: all, group: all, other: all, sticky: true })).toBe(0o1777);
    expect(
      FileMode.tmpfsOf({ owner: all, group: { r: true, x: true }, other: { r: true, x: true } }),
    ).toBe(0o755);
    expect(FileMode.tmpfsToOctal(FileMode.tmpfsOf({ owner: all, sticky: true }))).toBe("1700");
  });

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

describe("DirectoryMode", () => {
  it("adds only the setgid bit a shared directory needs", () => {
    const rx = { r: true, x: true } as const;
    expect(FileMode.dirOf({ owner: all, group: all, other: rx, setgid: true })).toBe(0o2775);
    expect(FileMode.dirOf({ owner: all, group: rx, other: rx })).toBe(0o755);
    expect(FileMode.dirOf({ owner: all, setgid: false })).toBe(0o700);
    expect(FileMode.dirToOctal(FileMode.dirOf({ owner: all, group: all, setgid: true }))).toBe(
      "2770",
    );
  });
});

describe("FileMode.withGroupWrite", () => {
  it("sets the group write bit and nothing else", () => {
    expect(FileMode.withGroupWrite(FileMode.fromStat(0o644))).toBe(0o664);
    expect(FileMode.withGroupWrite(FileMode.fromStat(0o664))).toBe(0o664);
    expect(FileMode.withGroupWrite(FileMode.fromStat(0o400))).toBe(0o420);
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

describe("FileMode.fromGoMode", () => {
  it("drops the type bits above the permissions", () => {
    expect(FileMode.fromGoMode(2 ** 31 + 0o755)).toBe(0o755);
    expect(FileMode.fromGoMode(2 ** 27 + 0o777)).toBe(0o777);
    expect(FileMode.fromGoMode(0o644)).toBe(0o644);
  });

  it("refuses negative, fractional and out-of-range values", () => {
    for (const bad of [-1, 0.5, Number.NaN, 2 ** 32]) {
      expect(() => FileMode.fromGoMode(bad), String(bad)).toThrow(RangeError);
    }
  });
});
