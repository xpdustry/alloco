import { describe } from "vitest";

import { noMapSemaphore } from "./noMapSemaphore.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(noMapSemaphore, {
  filename: "packages/server/src/storage/VolumeService.ts",
});

describe("alloco/no-map-semaphore", () => {
  rule.valid("allows a KeyedLock", "const locks = KeyedLock.make<Ids.VolumeId>();");

  rule.valid("allows a single semaphore", "const lock = yield* Semaphore.make(1);");

  rule.valid("allows maps of other values", "const outcomes = new Map<Ids.UnitId, Exit>();");

  rule.valid(
    "allows ordinary maps whose string initializers or comments mention Semaphore",
    'const labels = new Map<string, string>([["Semaphore", "permit"]]);',
  );

  rule.valid(
    "allows comments mentioning Semaphore inside new Map()",
    "const m = new Map(/* Semaphore */);",
  );

  rule.valid("allows setting other values", "outcomes.set(unitId, Exit.void);");

  rule.invalid(
    "reports a map of semaphores",
    "const locks = new Map<Ids.VolumeId, Semaphore.Semaphore>();",
  );

  rule.invalid(
    "reports a semaphore nested in the value type",
    "const held = new Map<K, { readonly lock: Semaphore.Semaphore; users: number }>();",
  );

  rule.invalid(
    "reports a map typed elsewhere",
    "interface State { readonly locks: Map<string, Semaphore.Semaphore> }",
  );

  rule.invalid(
    "reports an untyped map filled with semaphores",
    "locks.set(volume, Semaphore.makeUnsafe(1));",
  );
});
