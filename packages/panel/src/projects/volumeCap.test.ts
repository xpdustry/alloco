import { Bytes } from "@alloco/contract/pure";
import { describe, expect, it } from "vitest";

import { bytesOf, capOf, capProblem, ownerOf, volumeOwnerOf } from "./volumeCap.ts";

describe("a volume's disk limit as typed", () => {
  it("turns an amount in GiB into whole bytes", () => {
    expect(bytesOf("10")).toBe(10 * Bytes.GiB);
    expect(bytesOf("0.5")).toBe(512 * Bytes.MiB);
  });

  it("has no size until the amount is a number above zero", () => {
    for (const amount of ["", "  ", "0", "-1", "abc", "Infinity"]) {
      expect(bytesOf(amount), amount).toBeNull();
    }
  });

  it("shows a stored limit in GiB", () => {
    expect(capOf(20 * Bytes.GiB)).toBe("20");
    expect(capOf(512 * Bytes.MiB)).toBe("0.5");
  });

  it("round-trips any limit to the byte", () => {
    for (const bytes of [
      Bytes.GiB,
      3 * Bytes.GiB,
      1536 * Bytes.MiB,
      7 * Bytes.MiB,
      Bytes.MiB + 12_345,
    ]) {
      expect(bytesOf(capOf(bytes))).toBe(bytes);
    }
  });
});

describe("what keeps a new disk limit from saving", () => {
  it("refuses a missing size", () => {
    expect(capProblem(null, undefined)).toBe("Disk limit must be greater than zero.");
  });

  it("refuses a limit below what the volume already holds", () => {
    expect(capProblem(Bytes.GiB, 2 * Bytes.GiB)).toBe(
      "This volume currently uses 2 GiB. The limit cannot be set lower.",
    );
  });

  it("accepts a limit at or above usage, or while usage is unread", () => {
    expect(capProblem(Bytes.GiB, Bytes.GiB)).toBeNull();
    expect(capProblem(Bytes.GiB, undefined)).toBeNull();
  });

  it("checks the file count even when the bytes fit", () => {
    expect(capProblem(8 * Bytes.MiB, 0, 1024)).toBeNull();
    expect(capProblem(8 * Bytes.MiB, 0, 1025)).toContain("allows 1,024");
    expect(capProblem(Bytes.GiB, 0, 65537)).toContain("allows 65,536");
    expect(capProblem(2 * Bytes.GiB, 0, 65537)).toBeNull();
  });
});

describe("a volume's owner", () => {
  it("takes a whole uid from 0", () => {
    expect(ownerOf("1000")).toBe(1000);
    expect(ownerOf("0")).toBe(0);
  });

  it("refuses a blank field rather than reading it as root", () => {
    expect(ownerOf("")).toBeNull();
    expect(ownerOf("  ")).toBeNull();
  });

  it("refuses negatives and fractions", () => {
    expect(ownerOf("-1")).toBeNull();
    expect(ownerOf("1.5")).toBeNull();
    expect(ownerOf("x")).toBeNull();
  });
});

describe("a new volume's owner as typed", () => {
  it("names both ids, or neither for the first server to mount it", () => {
    expect(volumeOwnerOf("", " ")).toEqual({});
    expect(volumeOwnerOf("1001", "2000")).toEqual({ ownerUid: 1001, ownerGid: 2000 });
    expect(volumeOwnerOf("1001", "")).toBeNull();
    expect(volumeOwnerOf("-1", "1000")).toBeNull();
  });
});
