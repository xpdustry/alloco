import type { Progress } from "@alloco/core/machines/Machine.ts";
import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";

import type { StepRecord } from "./Journal.ts";
import { Operation, type State } from "./OperationLifecycle.ts";

interface Snapshot {
  readonly phase: State;
  readonly step: StepRecord["state"];
  readonly progress: Progress;
  readonly owner: "held" | "free" | "other";
  readonly protectedCopy: boolean;
  readonly discarded: boolean;
}

const initial: Snapshot = {
  phase: { _tag: "running" },
  step: "running",
  progress: "fresh",
  owner: "held",
  protectedCopy: false,
  discarded: false,
};

const drive = (snapshot: Snapshot): Snapshot => {
  const { phase, step, progress, discarded } = snapshot;
  const record: StepRecord = {
    idx: 0,
    tag: "copy",
    state: step,
    checkpoint: { input: {} },
    writers: [],
    attempts: 1,
    deadlineAt: null,
    startedAt: null,
    finishedAt: null,
  };
  const action = Operation.next(phase, [record], progress);
  switch (action._tag) {
    case "Wait":
      return snapshot;
    case "Verify":
      return { ...snapshot, progress: "verified" };
    case "RunStep":
      assert.isFalse(discarded, "a step needs its inputs");
      assert.strictEqual(progress, "verified");
      assert.strictEqual(step, "running");
      return { ...snapshot, step: "done" };
    case "Complete":
      assert.strictEqual(step, "done");
      return {
        ...snapshot,
        phase: Operation.transition(phase, { _tag: "Completed", verified: step === "done", at: 0 }),
      };
    case "StopWorkers": {
      if (action.cancel.length === 0) return { ...snapshot, progress: "stopped" };
      assert.strictEqual(action.cancel[0]?.idx, 0);
      assert.strictEqual(phase._tag, "abandoning");
      const next = Operation.transition(phase, { _tag: "WorkersStopped", at: 0 });
      assert.strictEqual(next._tag, "ending");
      return { ...snapshot, step: "cancelled", phase: next, progress: "stopped" };
    }
    case "Cleanup":
      assert.deepStrictEqual(action.steps, [record]);
      assert.strictEqual(progress, "stopped");
      assert.include(["failed", "cancelled"], step);
      return { ...snapshot, discarded: true, progress: "cleaned" };
    case "Finish":
      assert.isTrue(discarded);
      assert.strictEqual(progress, "cleaned");
      return {
        ...snapshot,
        phase: Operation.transition(phase, { _tag: "Cleaned", vacant: false, at: 0 }),
      };
  }
};

const release = function* (snapshot: Snapshot): Generator<readonly [string, Snapshot]> {
  for (const standalone of [false, true]) {
    for (const copied of [false, true]) {
      const move = Operation.decide(snapshot.phase, {
        _tag: "ReleaseLocks",
        standalone,
        copied,
        at: 0,
      });
      assert.strictEqual(move._tag === "Moved", standalone && copied);
      if (move._tag === "Moved")
        yield [
          "release locks",
          { ...snapshot, owner: "free", protectedCopy: standalone && copied },
        ];
    }
  }
};

const recovery = function* (fresh: Snapshot): Generator<readonly [string, Snapshot]> {
  const { phase, step } = fresh;
  if (phase._tag === "attention" || phase._tag === "blocked") {
    for (const action of ["Retry", "Abandon"] as const) {
      const next = Operation.transition(phase, { _tag: action, at: 0 });
      yield [action, { ...fresh, phase: next, step: next._tag === "running" ? "running" : step }];
    }
  }
  if (phase._tag === "abandoning" || phase._tag === "ending") {
    const next = Operation.transition(phase, { _tag: "Blocked", at: 0 });
    assert.strictEqual(next._tag, phase._tag === "abandoning" ? "attention" : "blocked");
    yield ["cleanup blocked", { ...fresh, phase: next }];
  }
  if (phase._tag === "blocked") {
    const next = Operation.transition(phase, { _tag: "Resume", at: 0 });
    assert.deepStrictEqual(next, { _tag: "ending", failed: phase.failed });
    yield ["resume cleanup", { ...fresh, phase: next }];
  }
};

it("orders verification, lock release and cleanup across crashes, retry and abandonment", () => {
  explore<Snapshot>({
    initial: [initial],
    maxStates: 200,
    *steps(snapshot) {
      const { phase, step, owner } = snapshot;
      const fresh = { ...snapshot, progress: "fresh" } as const;
      yield ["crash", fresh];
      yield ["drive", drive(snapshot)];
      if (owner === "free")
        yield ["competing operation takes lock", { ...snapshot, owner: "other" }];
      if (phase._tag === "running" && step === "running") {
        for (const destructive of [false, true]) {
          const failed = Operation.transition(phase, { _tag: "Failed", destructive, at: 0 });
          yield [
            destructive ? "fail during write" : "fail before write",
            { ...fresh, phase: failed, step: destructive ? "needs_attention" : "failed" },
          ];
        }
        if (owner === "held") yield* release(snapshot);
      }
      yield* recovery(fresh);
    },
    rules: {
      "discarded inputs cannot be reused": ({ discarded, phase }) =>
        !discarded || (phase._tag !== "running" && phase._tag !== "attention"),
      "only a standalone copy can surrender its lock": ({ owner, protectedCopy }) =>
        owner !== "other" || protectedCopy,
    },
  });
});
