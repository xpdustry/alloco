import { assert, it } from "@effect/vitest";

import { inspect, tick } from "./ProbeSchedule.ts";

it.each([
  { task: "ended", free: "ended", pending: "ended" },
  { task: "paused", free: "paused", pending: "paused" },
  { task: "running", free: "launch", pending: "inspect" },
] as const)("schedules a probe on a $task task", ({ task, free, pending }) => {
  assert.strictEqual(tick(false, task), free);
  assert.strictEqual(tick(true, task), pending);
});

it("retries the kill until the previous probe has exited", () => {
  assert.strictEqual(inspect(null), "kill");
  assert.strictEqual(inspect(0), "launch");
  assert.strictEqual(inspect(1), "launch");
});
