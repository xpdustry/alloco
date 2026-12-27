import * as TestPlanner from "@alloco/core/machines/TestPlanner.ts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type * as Journal from "./Journal.ts";
import { Operation } from "./OperationLifecycle.ts";

it.effect("every lifecycle branch is reachable and ending is irreversible", () =>
  Effect.gen(function* () {
    const report = yield* TestPlanner.check(Operation, {
      events: [true, false].flatMap((value) => [
        { _tag: "ReleaseLocks", standalone: value, copied: value, at: 0 },
        { _tag: "Failed", destructive: value, at: 0 },
        { _tag: "Completed", verified: value, at: 0 },
        { _tag: "Cleaned", vacant: value, at: 0 },
      ]),
    });
    assert.deepStrictEqual(report.problems, []);
    assert.deepStrictEqual(report.holds["ending"], ["irreversible"]);
    assert.deepStrictEqual(report.holds["blocked"], ["irreversible"]);
  }),
);

it.effect("only a standalone backup with a committed copy may release locks early", () =>
  Effect.gen(function* () {
    for (const standalone of [true, false]) {
      for (const copied of [true, false]) {
        const move = yield* Operation.plan(
          { _tag: "running" },
          { _tag: "ReleaseLocks", standalone, copied, at: 0 },
        );
        assert.strictEqual(move._tag, standalone && copied ? "Moved" : "Stayed");
      }
    }
  }),
);

it("plans the active step and preserves cleanup obligations when the plan changes", () => {
  const step = (idx: number, state: Journal.StepRecord["state"]): Journal.StepRecord => ({
    idx,
    state,
    tag: "copy",
    checkpoint: { input: {} },
    writers: [],
    attempts: 0,
    deadlineAt: null,
    startedAt: null,
    finishedAt: null,
  });
  const copied = step(0, "done");
  const writing = step(1, "running");
  const waiting = step(2, "waiting");
  const steps = [copied, writing, waiting];
  const running = { _tag: "running" } as const;
  assert.deepStrictEqual(Operation.next(running, steps, "fresh"), { _tag: "Verify" });
  assert.deepStrictEqual(Operation.next(running, steps, "verified"), {
    _tag: "RunStep",
    step: writing,
  });
  assert.deepStrictEqual(Operation.next(running, [step(0, "waiting"), writing], "verified"), {
    _tag: "RunStep",
    step: step(0, "waiting"),
  });
  assert.deepStrictEqual(Operation.next(running, [copied], "verified"), { _tag: "Complete" });
  assert.deepStrictEqual(Operation.next({ _tag: "attention" }, steps, "verified"), {
    _tag: "Wait",
  });
  const failed = step(0, "failed");
  const ending = { _tag: "ending", failed: true } as const;
  const interrupted = [failed, writing, waiting];
  const stop = { _tag: "StopWorkers" as const, steps: interrupted, cancel: [writing] };
  assert.deepStrictEqual(Operation.next(ending, interrupted, "fresh"), stop);
  assert.deepStrictEqual(Operation.next(ending, interrupted, "stopped"), stop);
  const cancelled = step(1, "cancelled");
  const recorded = [failed, cancelled, waiting];
  assert.deepStrictEqual(Operation.next(ending, recorded, "fresh")._tag, "StopWorkers");
  assert.deepStrictEqual(Operation.next(ending, recorded, "stopped"), {
    _tag: "Cleanup",
    steps: [failed, cancelled],
  });
  assert.deepStrictEqual(Operation.next(ending, recorded, "cleaned"), { _tag: "Finish" });
});
