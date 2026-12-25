import { Ids } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Queue from "effect/Queue";

import { now, type ReconcilerState } from "./ReconcilerState.ts";
import type { UnitPasses } from "./UnitPasses.ts";

interface UnitLoopsDependencies {
  readonly wakeQueue: ReconcilerState["wakeQueue"];
  readonly timers: ReconcilerState["timers"];
  readonly runPass: UnitPasses["runPass"];
  readonly unitLocks: ReconcilerState["unitLocks"];
}

export const makeUnitLoops = Effect.fnUntraced(function* ({
  wakeQueue,
  timers,
  runPass,
  unitLocks,
}: UnitLoopsDependencies) {
  const loops = yield* FiberMap.make<Ids.UnitId>();

  /**
   * Lives as long as its unit, so it has no span, and each woken pass that acts starts its own
   * trace: under one span, every pass the unit ever runs would join the trace of whoever first
   * woke it.
   */
  const loop = Effect.fnUntraced(function* (unitId: Ids.UnitId) {
    const queue = yield* wakeQueue(unitId);
    while (true) {
      const due = timers.get(unitId);
      const { mono } = yield* now;
      if (due === undefined) yield* Queue.take(queue);
      else if (due > mono) {
        yield* Effect.raceFirst(Queue.take(queue), Effect.sleep(Duration.millis(due - mono)));
      }
      const ran = yield* runPass(unitId, true).pipe(Effect.withTracerEnabled(false));
      if (!ran) return;
    }
  });

  const ensureLoop = (unitId: Ids.UnitId) =>
    Effect.asVoid(
      // Register before running, so a pass that wakes its own unit finds this loop instead of
      // forking another.
      Background.run(loops, unitId, { onlyIfMissing: true, startImmediately: false })(loop(unitId)),
    );

  const wake = (unitId: Ids.UnitId): Effect.Effect<void> =>
    Effect.andThen(
      Effect.flatMap(wakeQueue(unitId), (queue) => Queue.offer(queue, undefined)),
      ensureLoop(unitId),
    );

  /** Runs `effect` with the unit's loop stopped (interrupting any pass), then resumes the loop. */
  const quiesced = <A, E>(
    unitId: Ids.UnitId,
    effect: Lease.Use<typeof LockOrder.Locks.unit, Ids.UnitId, A, E>,
  ) =>
    Effect.andThen(FiberMap.remove(loops, unitId), unitLocks.withKey(unitId, effect)).pipe(
      Effect.ensuring(wake(unitId)),
    );

  return { wake, quiesced, loops, ensureLoop };
});

export type UnitLoops = Effect.Success<ReturnType<typeof makeUnitLoops>>;
