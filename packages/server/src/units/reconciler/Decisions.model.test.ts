import { Ids } from "@alloco/contract";
import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import { pipe } from "effect/Function";
import * as Inspectable from "effect/Inspectable";

import { decide, type Readiness } from "./Decisions.ts";
import { EMPTY } from "./Supervision.ts";

const unitId = Ids.UnitId.make("unt_01hzzzzzzzzzzzzzzzzzzzzzzz");
const dependency = Ids.UnitId.make("unt_01hzzzzzzzzzzzzzzzzzzzzzzd");
const readiness: Readiness = { kind: "running", intervalMs: 0, timeoutMs: 20 };
const barriers = pipe(
  Arr.Do,
  Arr.bind("intent", () => [false, true]),
  Arr.bind("held", () => [false, true]),
  Arr.bind("halted", () => [false, true]),
  Arr.bind("recovering", () => [false, true]),
  Arr.bind("blocked", () => [false, true]),
);

const firstBarrier = ({ intent, held, halted, recovering, blocked }: (typeof barriers)[number]) => {
  if (intent) return "stopEnded";
  if (held) return "held";
  if (halted) return "halted";
  if (recovering) return "recovering";
  if (blocked) return "waitingOnDependencies";
  return null;
};

it.each([
  { manual: false, slot: false },
  { manual: false, slot: true },
  { manual: true, slot: false },
  { manual: true, slot: true },
])("checks overlapping start barriers with manual=$manual and slot=$slot", ({ manual, slot }) => {
  for (const flags of barriers) {
    const { intent, held, halted, recovering, blocked } = flags;
    const plan = decide(
      {
        unitId,
        wanted: "running",
        state: halted ? "halted" : "stopped",
        cause: null,
        openRun: null,
        lastRun: null,
        generation: 1,
        intent: intent ? { containerId: "old", reason: "stop", at: 0 } : null,
        held,
        readiness,
        savedReadiness: readiness,
        blockers: blocked ? [{ _tag: "queued", unitId: dependency }] : [],
        dependencyWaitMs: 10,
        configPending: false,
      },
      null,
      { recovering },
      { ...EMPTY, manual, slot: slot ? { _tag: "held", readyBy: 20 } : EMPTY.slot },
      { mono: 1, wall: 1 },
    );
    const expected = firstBarrier(flags) ?? (manual || slot ? "start" : "queued");
    const scenario = Inspectable.toStringUnknown(flags);
    assert.strictEqual(plan.row, expected, scenario);
    assert.strictEqual(plan.action._tag === "start", expected === "start", scenario);
    assert.strictEqual(plan.closeIntent, intent, scenario);
  }
});
