import { assert, describe, it } from "@effect/vitest";

import { wholeOf } from "./TestUnitReconciler.ts";

describe("lifecycle/TestUnitReconciler", () => {
  it("replays any seed a failure printed, negative ones too", () => {
    const set = ["-6064002158214091", "42", "0", " 7 ", undefined, "", "1.5", "seed", "2e16"];
    assert.deepStrictEqual(Array.from(set, wholeOf), [
      -6064002158214091,
      42,
      0,
      7,
      null,
      null,
      null,
      null,
      null,
    ]);
  });
});
