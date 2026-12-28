import { assert, it } from "@effect/vitest";

import { action, plan } from "./UnitRestart.ts";

const requests = [
  { mode: "start", before: "unchecked", owed: true },
  { mode: "restart", before: "running", owed: true },
  { mode: "restart", before: "stopped", owed: false },
  { mode: "resume", before: "unwanted", owed: false },
  { mode: "resume", before: "current", owed: false },
  { mode: "resume", before: "unchecked", owed: true },
] as const;

it.each(requests)(
  "honors the $mode checkpoint from $before on every retry",
  ({ mode, before, owed }) => {
    const running = plan(mode, before);
    assert.strictEqual(running, owed);
    if (!running) {
      assert.strictEqual(action(running, mode, "unchecked"), "skip");
      return;
    }
    assert.strictEqual(action(running, mode, "stopped"), "start");
    assert.strictEqual(action(running, mode, "running"), mode === "start" ? "start" : "restart");
    if (mode === "resume") assert.strictEqual(action(running, mode, "current"), "skip");
  },
);
