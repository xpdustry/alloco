import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import { pipe } from "effect/Function";

import { Reconciler, type Row } from "./Decisions.ts";
import {
  contention,
  type Contention,
  contentionSteps,
  initial,
  observe,
  pass,
  successors,
  type Observation,
  type State,
  type Trouble,
} from "./TestReconciler.ts";

const cases = pipe(
  Arr.Do,
  Arr.bind("wanted", () => ["stopped", "running"] as const),
  Arr.bind("held", () => [false, true]),
  Arr.bind("stop", () => ["none", "planned", "late"] as const),
  Arr.bind("configPending", () => [false, true]),
  Arr.bind("blocker", () => ["none", "idle", "queued", "starting"] as const),
  Arr.bind("streak", () => [0, 1, 2] as const),
  Arr.bind("open", () => ["none", "unready", "ready"] as const),
  Arr.bind("recovering", () => [false, true]),
);

const observations: ReadonlyArray<Observation> = [
  "live",
  "replaced",
  "paused",
  "missing",
  "crash",
  "oom",
  "reboot",
  "lost",
  "restarted",
];

const seeds = function* (kind: "running" | "docker" | "probe") {
  for (const scene of cases) {
    const state = initial({ ...scene, kind });
    for (const seen of observations) {
      yield observe(state, seen);
    }
  }
};

it("converges through pauses, waits for a slot and repeated crashes for every readiness mode", () => {
  let total = 0;
  for (const kind of ["running", "docker", "probe"] as const) {
    const reached = new Set<Row>();
    total += explore<State>({
      initial: seeds(kind),
      maxStates: 60_000,
      settleWithin: 48,
      steps(state) {
        const plan = pass(state);
        reached.add(plan.row);
        return successors(state, plan);
      },
    });
    assert.sameMembers([...reached], [...Reconciler.rules]);
  }
  assert.strictEqual(total, 85_902);
});

const TROUBLES: ReadonlyArray<Trouble> = [
  "none",
  "hangs",
  "fails",
  "held",
  "refused",
  "hangs later",
  "held later",
];

it("leaves no start slot unused while a server could take it, whatever becomes of those before it", () => {
  const contended = pipe(
    Arr.Do,
    Arr.bind("first", () => TROUBLES),
    Arr.bind("second", () => TROUBLES),
    Arr.bind("third", () => TROUBLES),
    Arr.bind("limit", () => [1, 2, 3]),
    Arr.bind("gathered", () => [false, true]),
    Arr.map(({ first, second, third, limit, gathered }) =>
      contention([first, second, third], limit, gathered),
    ),
  );
  const total = explore<Contention>({
    initial: contended,
    maxStates: 200_000,
    settleWithin: 40,
    steps: contentionSteps,
  });
  assert.isAbove(total, contended.length);
});
