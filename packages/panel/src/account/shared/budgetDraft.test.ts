import { Bytes } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";

import { positionOf } from "../../ui/sliderStops.ts";
import { budgetFieldError, budgetOf, draftOf, UNLIMITED_DRAFT } from "./budgetDraft.ts";

const capped = (cpuMillis: string) => ({ ...UNLIMITED_DRAFT, cpuMillis });

describe("budgetDraft", () => {
  it("accepts 0 and fractions, and refuses what is not an amount", () => {
    assert.deepStrictEqual(budgetOf(capped("0")), {
      cpuMillis: 0,
      memoryMiB: null,
      diskMiB: null,
    });
    assert.strictEqual(budgetOf(capped(" 0.5 "))?.cpuMillis, 500);
    for (const typed of ["", " ", "-1", "abc", "Infinity"]) {
      assert.isNull(budgetOf(capped(typed)));
      assert.strictEqual(
        budgetFieldError(typed, "cpuMillis"),
        "Enter 0 or more, or switch to Unlimited.",
      );
    }
  });

  it("refuses an amount past what the node stores", () => {
    assert.strictEqual(
      budgetFieldError("9007199254740992", "memoryMiB"),
      "Value is too large. Use Unlimited instead.",
    );
    const largest = `${Bytes.MAX_MIB / 1024}`;
    assert.strictEqual(budgetOf({ ...UNLIMITED_DRAFT, diskMiB: largest })?.diskMiB, Bytes.MAX_MIB);
  });

  it("keeps an untouched amount exactly as it was saved", () => {
    const saved = { cpuMillis: 1125, memoryMiB: 1500, diskMiB: 250_000 };
    const draft = draftOf(saved);
    assert.deepStrictEqual(draft, { cpuMillis: "1.125", memoryMiB: "1.465", diskMiB: "244.14" });
    assert.deepStrictEqual(budgetOf({ ...draft, cpuMillis: "2" }, saved), {
      ...saved,
      cpuMillis: 2000,
    });
  });

  it("places an amount between the stops around it", () => {
    const stops = [1, 2, 4, 8];
    assert.strictEqual(positionOf(stops, 4), 2);
    assert.strictEqual(positionOf(stops, 100), 3);
    assert.isTrue(positionOf(stops, 3) > 1 && positionOf(stops, 3) < 2);
  });
});
