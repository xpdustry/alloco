import { Ids, OperationSteps } from "@alloco/contract";
import type { Progress } from "@alloco/core/machines/Machine.ts";
import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";
import * as Option from "effect/Option";

import * as Journal from "./Journal.ts";
import { canTake } from "./Locks.ts";
import { Operation, type State } from "./OperationLifecycle.ts";
import { releaseRequest } from "./OperationTransitions.ts";

interface Snapshot {
  readonly phase: State;
  readonly step: Journal.StepRecord["state"];
  readonly progress: Progress;
  readonly protectedCopy: boolean;
  readonly discarded: boolean;
}

const initial: Snapshot = {
  phase: { _tag: "running" },
  step: "running",
  progress: "fresh",
  protectedCopy: false,
  discarded: false,
};

const copyStep = (step: Snapshot["step"], copied: boolean): Journal.StepRecord => ({
  idx: 0,
  tag: OperationSteps.BACKUP.copy,
  state: step,
  checkpoint: { input: {}, state: { phase: copied ? "copied" : "measured" } },
  writers: [],
  attempts: 1,
  deadlineAt: null,
  startedAt: null,
  finishedAt: null,
});

const drive = (snapshot: Snapshot): Snapshot => {
  const { phase, step, progress, discarded } = snapshot;
  const record = copyStep(step, snapshot.protectedCopy);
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

const ids = {
  backup: Ids.OperationId.make("op_00000000000000000000000001"),
  restore: Ids.OperationId.make("op_00000000000000000000000002"),
};
type Actor = keyof typeof ids;

interface World {
  readonly backup: Snapshot | null;
  readonly restore: Snapshot | null;
  readonly owner: Ids.OperationId | null;
}

const restart = (snapshot: Snapshot | null): Snapshot | null => {
  if (snapshot === null) return null;
  const phase = Journal.phaseOf(Journal.storedPhase(snapshot.phase, 1));
  assert.deepStrictEqual(phase, snapshot.phase);
  return { ...snapshot, phase, progress: "fresh" };
};

const advance = function* (
  actor: Actor,
  snapshot: Snapshot,
): Generator<readonly [string, Snapshot]> {
  const { phase, step } = snapshot;
  const fresh = { ...snapshot, progress: "fresh" } as const;
  yield ["drive", drive(snapshot)];
  yield* recovery(fresh);
  if (phase._tag !== "running" || step !== "running") return;
  for (const destructive of [false, true]) {
    const failed = Operation.transition(phase, { _tag: "Failed", destructive, at: 0 });
    yield [
      destructive ? "fail during write" : "fail before write",
      { ...fresh, phase: failed, step: destructive ? "needs_attention" : "failed" },
    ];
  }
  if (snapshot.protectedCopy) return;
  for (const copied of [false, true]) {
    const event = releaseRequest(`volume.${actor}`, Option.some(copyStep(step, copied)));
    const move = Operation.decide(phase, { ...event, at: 0 });
    assert.strictEqual(move._tag === "Moved", actor === "backup" && copied);
    if (move._tag === "Moved") {
      assert.deepStrictEqual(move.next, phase);
      yield ["commit copy and release", { ...snapshot, protectedCopy: true }];
    }
  }
};

const valid = (world: World, actor: Actor) => {
  const op = world[actor];
  if (op === null) return world.owner !== ids[actor];
  const phase = op.phase._tag;
  if (op.discarded && (phase === "running" || phase === "attention")) return false;
  const finished = phase === "done" || phase === "failed" || phase === "cancelled";
  return (world.owner === ids[actor]) === (!finished && !op.protectedCopy);
};

it("keeps a shared volume exclusive across copy, restore, cleanup and restart", () => {
  const count = explore<World>({
    initial: [{ backup: null, restore: null, owner: null }],
    maxStates: 10000,
    *steps(world) {
      yield [
        "node restart",
        { ...world, backup: restart(world.backup), restore: restart(world.restore) },
      ];
      for (const actor of ["backup", "restore"] as const) {
        const op = world[actor];
        if (op === null) {
          if (canTake(ids[actor], world.owner))
            yield [`admit ${actor}`, { ...world, [actor]: initial, owner: ids[actor] }];
          continue;
        }
        for (const [name, next] of advance(actor, op)) {
          const release =
            (!op.protectedCopy && next.protectedCopy) ||
            Journal.storedPhase(next.phase, 1).finished_at !== null;
          const owner = release && world.owner === ids[actor] ? null : world.owner;
          yield [`${actor}: ${name}`, { ...world, [actor]: next, owner }];
        }
      }
    },
    rules: {
      "backup owns the volume until its copy commits or it finishes": (world) =>
        valid(world, "backup"),
      "restore owns the volume through cleanup": (world) => valid(world, "restore"),
    },
  });
  assert.strictEqual(count, 1025);
});
