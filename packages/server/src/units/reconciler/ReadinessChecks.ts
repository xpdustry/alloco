import { Ids } from "@alloco/contract";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Str from "effect/String";

import * as UnitProbes from "../UnitProbes.ts";
import type { Options } from "../UnitReconciler.ts";
import * as Decisions from "./Decisions.ts";
import * as ReconcileRows from "./ReconcileRows.ts";
import { now, type ReconcilerState } from "./ReconcilerState.ts";
import { released } from "./StartSlot.ts";

const NOT_CAPTURED: Decisions.ProbeAnswer = {
  ok: false,
  detail: "The console of this run is not captured yet.",
};

/** How many console pages one readiness check reads; the next check carries on from there. */
const CONSOLE_PAGES = 4;

const CONSOLE_PAGE_LINES = 5000;

interface ReadinessChecksDependencies {
  readonly options: Options;
  readonly memoryOf: ReconcilerState["memoryOf"];
  readonly memories: ReconcilerState["memories"];
  readonly recordFor: ReconcilerState["recordFor"];
  readonly wakeWaiting: ReconcilerState["wakeWaiting"];
  readonly wake: (unitId: Ids.UnitId) => Effect.Effect<void>;
}

export const makeReadinessChecks = Effect.fnUntraced(function* ({
  options,
  memoryOf,
  memories,
  recordFor,
  wakeWaiting,
  wake,
}: ReadinessChecksDependencies) {
  const broker = yield* Effect.serviceOption(ConsoleBroker);

  const probe = options.probe ?? UnitProbes.live;

  /** What the run's console shows of `doneLine`, read on from where the last check stopped. */
  const consoleAnswer = Effect.fn("UnitReconciler.consoleAnswer")(function* (
    unitId: Ids.UnitId,
    read: ReconcileRows.Read,
    run: Decisions.OpenRun,
    doneLine: string,
  ) {
    if (Option.isNone(broker)) return NOT_CAPTURED;
    const first =
      read.firstSeq ??
      broker.value.runLines(unitId, run.containerId, run.generation)?.firstSeq ??
      null;
    if (first === null) return NOT_CAPTURED;
    let cursor = memoryOf(unitId).probeSeq ?? first - 1;
    for (let page = 0; page < CONSOLE_PAGES; page += 1) {
      const found = yield* Effect.option(
        broker.value.readAfter(unitId, cursor, CONSOLE_PAGE_LINES),
      );
      if (Option.isNone(found)) return NOT_CAPTURED;
      const lines = found.value.lines;
      const printed = Arr.some(
        lines,
        (line) => line.stream !== "stdin" && Str.includes(doneLine)(line.text),
      );
      if (printed) return { ok: true, detail: `The console printed "${doneLine}".` };
      const last = Arr.last(lines);
      if (Option.isNone(last)) break;
      cursor = last.value.seq;
    }
    memories.set(unitId, { ...memoryOf(unitId), probeSeq: cursor });
    return { ok: false, detail: `The console has not printed "${doneLine}" yet.` };
  });

  const answerOf = (
    unitId: Ids.UnitId,
    read: ReconcileRows.Read,
    run: Decisions.OpenRun,
  ): Effect.Effect<Decisions.ProbeAnswer | null> => {
    const check = read.readiness;
    switch (check.type) {
      case "tcp":
      case "http":
        return probe(read.bridgeIp, check);
      case "console":
        return consoleAnswer(unitId, read, run, check.doneLine);
      case "running":
      case "docker":
        return Effect.succeed(null);
    }
  };

  /**
   * Asks the unready run once, and keeps the answer if it is news. A yes gives back the unit's
   * start slot and wakes the units that start after it.
   */
  const probing = Effect.fn("UnitReconciler.probing")(function* (
    unitId: Ids.UnitId,
    read: ReconcileRows.Read,
  ) {
    const run = read.rows.openRun;
    if (run === null) return;
    const answer = yield* answerOf(unitId, read, run);
    if (answer === null) return;
    const said = run.probe;
    if (!answer.ok && said !== null && !said.ok && said.detail === answer.detail) return;
    const clock = yield* now;
    yield* recordFor(
      unitId,
      ReconcileRows.recordReadiness(
        unitId,
        run.runId,
        { ready: answer.ok, probe: answer },
        clock.wall,
      ),
    );
    if (!answer.ok) return;
    const memory = memoryOf(unitId);
    memories.set(unitId, {
      ...memory,
      slot: released(memory.slot, clock.mono),
      probedAt: null,
      probeSeq: null,
    });
    yield* wakeWaiting;
    yield* wake(unitId);
  });

  return { probing };
});

export type ReadinessChecks = Effect.Success<ReturnType<typeof makeReadinessChecks>>;
