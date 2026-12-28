import { Ids } from "@alloco/contract";
import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";

import { decide, type Plan, type Rows } from "./Decisions.ts";
import { EMPTY, granted, ran } from "./Supervision.ts";

const unitId = Ids.UnitId.make("unt_01hzzzzzzzzzzzzzzzzzzzzzzz");
const runId = Ids.RunId.make("run_01hzzzzzzzzzzzzzzzzzzzzzzz");
const readiness = { kind: "running", intervalMs: 10, timeoutMs: 20 } as const;
const deliveries = { immediate: [0], late: [6000], never: [], twice: [0, 9000] };
const nanos = (ms: number) => BigInt(ms) * 1_000_000n;
const recorded = (rows: Rows, plan: Plan): Rows => ({
  ...rows,
  ...plan.state,
  lastRun: plan.close ?? rows.lastRun,
  openRun: plan.close === null ? rows.openRun : null,
});

interface History {
  readonly at: number;
  readonly generation: number;
  readonly memory: typeof EMPTY;
  readonly wakes: ReadonlyArray<number>;
}

const exit = (history: History, oom: boolean, delivery: keyof typeof deliveries): History => {
  let { at, memory, wakes } = history;
  const generation = history.generation + 1;
  const startedAt = nanos(at);
  const diedAt = at + 1000;
  const seen = {
    containerId: "c1",
    running: false,
    paused: false,
    startedAt,
    finishedAt: nanos(diedAt),
    exitCode: oom ? 137 : 1,
    oomKilled: oom,
    rebooted: false,
    health: "starting",
  } as const;
  let rows: Rows = {
    unitId,
    wanted: "running",
    held: false,
    intent: null,
    configPending: false,
    readiness,
    savedReadiness: readiness,
    blockers: [],
    dependencyWaitMs: 50,
    openRun: {
      runId,
      containerId: "c1",
      generation,
      engineStartedAt: startedAt,
      startedAt: at,
      readyAt: at,
      readyBy: null,
      probe: null,
    },
    generation,
    lastRun: null,
    state: "running",
    cause: null,
  };
  // A late or repeated die from a previous run can wake the next one.
  wakes = [
    ...wakes,
    ...deliveries[delivery].map((delay) => diedAt + delay),
    diedAt + 30_000,
    diedAt + 60_000,
  ];
  const expected = oom ? "after OOM" : "crash";
  let closed = false;
  for (let pass = 0; pass < 16; pass++) {
    if (wakes.length === 0) break;
    at = Math.max(diedAt, Math.min(...wakes));
    wakes = wakes.filter((wake) => wake > at);
    const plan = decide(rows, seen, { recovering: false }, memory, { mono: at, wall: at });
    if (plan.close !== null) {
      assert.isFalse(closed, "a duplicate notification must not close the run twice");
      assert.strictEqual(plan.close.cause, expected);
      closed = true;
    }
    rows = recorded(rows, plan);
    memory = plan.memory;
    if (plan.row === "queued") {
      memory = granted(memory, at);
      wakes = [...wakes, at + 1];
    } else if (plan.wakeAt !== null) wakes = [...wakes, plan.wakeAt];
    if (plan.action._tag === "start") {
      assert.isTrue(closed);
      assert.isBelow(generation, 3, "the third crash should halt");
      return { generation, at, wakes, memory: ran(memory, at) };
    }
    if (rows.state === "halted") {
      assert.isTrue(closed);
      assert.strictEqual(generation, 3);
      return { generation, at, wakes, memory };
    }
  }
  return assert.fail("No restart or halt within 16 passes");
};

it("counts each crash or OOM once even if the exit event is missing, late or duplicated", () => {
  explore<History>({
    initial: [{ generation: 0, at: 10_000, memory: EMPTY, wakes: [] }],
    maxStates: 600,
    *steps(history) {
      if (history.generation === 3) return;
      for (const delivery of ["immediate", "late", "never", "twice"] as const) {
        yield [`crash, ${delivery}`, exit(history, false, delivery)];
        yield [`OOM, ${delivery}`, exit(history, true, delivery)];
      }
    },
  });
});
