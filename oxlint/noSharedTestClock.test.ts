import { describe } from "vitest";

import { noSharedTestClock } from "./noSharedTestClock.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(noSharedTestClock, { filename: "fixture.test.ts" });

describe("alloco/no-shared-test-clock", () => {
  rule.valid(
    "allows a layer built per test",
    `
      import { layer } from "@effect/vitest";
      layer(Platform, { buildPerTest: true })("suite", (it) => {});
    `,
  );
  rule.valid(
    "allows a live lab without test services",
    `
      import { layer } from "@effect/vitest";
      layer(Platform, { excludeTestServices: true })("lab", (it) => {});
    `,
  );
  rule.valid(
    "ignores another function named layer",
    `
      const layer = (x: unknown) => (name: string, f: unknown) => undefined;
      layer(Platform)("suite", () => {});
    `,
  );
  rule.invalid(
    "reports a layer shared across a block",
    `
      import { layer } from "@effect/vitest";
      layer(Platform)("suite", (it) => {});
    `,
  );
  rule.invalid(
    "reports a layer whose options leave the clock shared",
    `
      import { layer } from "@effect/vitest";
      layer(Platform, { timeout: "1 minute", buildPerTest: false })("suite", (it) => {});
    `,
  );
});
