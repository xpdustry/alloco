import { Bytes } from "@alloco/contract/pure";
import { describe, expect, it } from "vitest";

import {
  budgetFieldError,
  budgetOf,
  budgetWords,
  draftOf,
  freeIn,
  isUnlimited,
  limitsDraftOf,
  limitsOf,
  UNLIMITED_DRAFT,
} from "./budget.ts";

const unlimited = { cpuMillis: null, memoryMiB: null, diskMiB: null };

describe("budget drafts", () => {
  const capped = (cpu: string) => ({ cpuMillis: cpu, memoryMiB: null, diskMiB: null });

  it("takes 0 and fractional cores, refusing only what is not an amount", () => {
    for (const typed of ["0", "0.1", "2", "0.0005", " 3 "]) {
      expect(budgetOf(capped(typed))).not.toBeNull();
      expect(budgetFieldError(typed, "cpuMillis")).toBeNull();
    }
    expect(budgetOf(capped("0"))).toEqual({ cpuMillis: 0, memoryMiB: null, diskMiB: null });
    for (const typed of ["", " ", "-1", "abc", "Infinity"]) {
      expect(budgetOf(capped(typed))).toBeNull();
      expect(budgetFieldError(typed, "cpuMillis")).toBe("Enter 0 or more, or switch to Unlimited.");
    }
  });

  it("never reads an empty capped field as a budget of 0", () => {
    expect(budgetOf({ cpuMillis: "", memoryMiB: "8", diskMiB: null })).toBeNull();
    expect(budgetOf({ cpuMillis: "4", memoryMiB: "", diskMiB: "100" })).toBeNull();
  });

  it("refuses an amount past what the contract stores, rather than sending it unlimited", () => {
    const tooLarge = "Value is too large. Use Unlimited instead.";
    for (const typed of ["1e308", "1e300", "9007199254740992"]) {
      expect(budgetOf({ cpuMillis: null, memoryMiB: typed, diskMiB: null })).toBeNull();
      expect(budgetFieldError(typed, "memoryMiB")).toBe(tooLarge);
    }
    expect(budgetOf(capped("1e308"))).toBeNull();
    expect(budgetFieldError("1e13", "cpuMillis")).toBe(tooLarge);
    expect(budgetFieldError(null, "diskMiB")).toBeNull();
  });

  it("takes the largest cap the contract stores, and not one MiB more", () => {
    const largest = String(Bytes.MAX_MIB / 1024);
    expect(budgetOf({ cpuMillis: null, memoryMiB: null, diskMiB: largest })).toEqual({
      cpuMillis: null,
      memoryMiB: null,
      diskMiB: Bytes.MAX_MIB,
    });
    const past = String((Bytes.MAX_MIB + 1) / 1024);
    expect(budgetOf({ cpuMillis: null, memoryMiB: null, diskMiB: past })).toBeNull();
    expect(budgetOf(capped("1000000"))?.cpuMillis).toBe(1_000_000_000);
    const cores = budgetOf(capped(String(Number.MAX_SAFE_INTEGER / 1000)))?.cpuMillis;
    expect(Number.isSafeInteger(cores)).toBe(true);
  });

  it("shows a 100-millicore budget as 0.1 cores and stores it back unchanged", () => {
    const budget = { cpuMillis: 100, memoryMiB: 0, diskMiB: 1 };
    expect(draftOf(budget)).toEqual({ cpuMillis: "0.1", memoryMiB: "0", diskMiB: "0.001" });
    expect(budgetOf(draftOf(budget), budget)).toEqual(budget);
  });

  it("shows an odd amount short, and keeps it until another is typed", () => {
    const budget = { cpuMillis: 1125, memoryMiB: 1500, diskMiB: 250_000 };
    const draft = draftOf(budget);
    expect(draft).toEqual({ cpuMillis: "1.125", memoryMiB: "1.465", diskMiB: "244.14" });
    expect(budgetOf({ ...draft, cpuMillis: "2" }, budget)).toEqual({ ...budget, cpuMillis: 2000 });
    expect(budgetOf({ ...draft, diskMiB: "244.1" }, budget)?.diskMiB).toBe(249_958);
  });

  it("round-trips every MiB and millicore amount exactly", () => {
    for (let amount = 0; amount <= 20_000; amount += 1) {
      const budget = { cpuMillis: amount, memoryMiB: amount, diskMiB: amount * 97 };
      expect(budgetOf(draftOf(budget), budget)).toEqual(budget);
    }
  });

  it("keeps an unlimited field unlimited, alone or beside capped ones", () => {
    expect(draftOf(unlimited)).toEqual(UNLIMITED_DRAFT);
    expect(budgetOf(UNLIMITED_DRAFT)).toEqual(unlimited);
    const mixed = { cpuMillis: 2000, memoryMiB: null, diskMiB: 10_240 };
    expect(draftOf(mixed)).toEqual({ cpuMillis: "2", memoryMiB: null, diskMiB: "10" });
    expect(budgetOf(draftOf(mixed))).toEqual(mixed);
    expect(budgetOf({ ...draftOf(mixed), cpuMillis: "" })).toBeNull();
    expect([isUnlimited(UNLIMITED_DRAFT), isUnlimited(draftOf(mixed))]).toEqual([true, false]);
  });

  it("words an unlimited field as unlimited", () => {
    const mixed = { cpuMillis: 2500, memoryMiB: null, diskMiB: 512 };
    expect(budgetWords(mixed, "cpuMillis")).toBe("2.5 cores");
    expect(budgetWords({ ...mixed, cpuMillis: 1000 }, "cpuMillis")).toBe("1 core");
    expect(budgetWords(mixed, "memoryMiB")).toBe("Unlimited");
    expect(budgetWords(mixed, "diskMiB")).toBe("0.5 GiB");
  });
});

describe("what a budget has free", () => {
  const usage = {
    free: { cpuMillis: 2500, memoryBytes: null, diskBytes: -2 * Bytes.GiB },
  };

  it("is the rest of a capped budget in cores or GiB, plus what the thing changed holds", () => {
    expect(freeIn(usage, "cpuMillis")).toBe(2.5);
    expect(freeIn(usage, "cpuMillis", 1000)).toBe(3.5);
  });

  it("is never below zero, even over budget", () => {
    expect(freeIn(usage, "diskMiB")).toBe(0);
    expect(freeIn(usage, "diskMiB", 3 * Bytes.GiB)).toBe(1);
  });

  it("is null when unlimited and unknown while unread", () => {
    expect(freeIn(usage, "memoryMiB")).toBeNull();
    expect(freeIn(undefined, "cpuMillis")).toBeUndefined();
  });

  it("counts a cap off a whole MiB exactly, so its own budget is never past it", () => {
    // A 2 GiB budget holding one volume of 1.5 GiB and 1 byte: its usage rounds up to 1537 MiB.
    const own = 1.5 * Bytes.GiB + 1;
    const single = { free: { cpuMillis: null, memoryBytes: null, diskBytes: 2 * Bytes.GiB - own } };
    expect(freeIn(single, "diskMiB", own)).toBe(2);
  });
});

describe("a server's limits as typed", () => {
  it("shows cores and GiB and stores millicores and MiB back", () => {
    const limits = { cpuMillis: 1500, memoryMiB: 768 };
    expect(limitsDraftOf(limits)).toEqual({ cores: "1.5", memoryGiB: "0.75" });
    expect(limitsOf(limitsDraftOf(limits))).toEqual(limits);
  });

  it("round-trips any whole MiB", () => {
    for (let memoryMiB = 16; memoryMiB <= 70_000; memoryMiB += 7) {
      expect(limitsOf(limitsDraftOf({ cpuMillis: 50, memoryMiB })).memoryMiB).toBe(memoryMiB);
    }
  });
});
