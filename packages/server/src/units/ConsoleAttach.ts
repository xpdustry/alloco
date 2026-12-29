/**
 * Keeps the console broker attached to each unit's run. Each unit has a loop of its own, so that
 * an attach that hangs holds up no other.
 */
import type { Ids } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { UnitReconciler, type UnitView } from "./UnitReconciler.ts";

const SETTLE_TIMEOUT = Duration.seconds(30);
const RETRY_MS = { base: 1000, max: 30_000 } as const;
const RECHECK_EVERY = Duration.seconds(30);

interface Options {
  /** How often every console is checked again; `null` for never. */
  readonly recheckEvery?: Duration.Duration | null;
}

const follow = Effect.fnUntraced(function* ({ recheckEvery = RECHECK_EVERY }: Options) {
  const reconciler = yield* UnitReconciler;
  const broker = yield* ConsoleBroker;
  const logger = yield* Logger;
  const loops = yield* FiberMap.make<Ids.UnitId>();
  const wakes = new Map<Ids.UnitId, Latch.Latch>();

  /** Whether the console is as the unit's run wants it. A start attaches its own. */
  const isSettled = Effect.fnUntraced(function* (unitId: Ids.UnitId, unit: UnitView | undefined) {
    if (unit?.starting === true) return true;
    const active = yield* Effect.map(broker.active(unitId), Option.getOrNull);
    const run = unit?.run ?? null;
    return active?.containerId === run?.containerId && active?.generation === run?.generation;
  });

  const settle = Effect.fn("ConsoleAttach.settle", { root: true })(function* (
    unitId: Ids.UnitId,
    unit: UnitView | undefined,
  ) {
    const run = unit?.run ?? null;
    if (run === null) return yield* broker.detach(unitId);
    yield* broker.attach(unitId, ContainerId.make(run.containerId), run.generation);
  });

  /** Settles the unit each time it is woken, and tries again on its own while it cannot. */
  const loop = Effect.fnUntraced(function* (unitId: Ids.UnitId, woken: Latch.Latch) {
    let failed = { run: "", count: 0 };
    while (true) {
      yield* woken.close;
      const unit = (yield* reconciler.views).get(unitId);
      const settled = yield* isSettled(unitId, unit);
      const reason = settled
        ? null
        : yield* settle(unitId, unit).pipe(
            Effect.as(null),
            Effect.timeoutOrElse({
              duration: SETTLE_TIMEOUT,
              orElse: () => Effect.succeed("timeout"),
            }),
            Effect.catch((error) => Effect.succeed(error._tag)),
          );
      if (reason === null) {
        if ((unit?.run ?? null) === null && unit?.starting !== true) return;
        yield* woken.await;
        continue;
      }
      yield* logger.emit("console.attach.failed", { unitId, reason }, "warn");
      const run = `${unit?.run?.containerId}:${unit?.run?.generation}`;
      failed = { run, count: failed.run === run ? failed.count + 1 : 0 };
      const delay = Math.min(RETRY_MS.base * 2 ** failed.count, RETRY_MS.max);
      yield* Effect.raceFirst(woken.await, Effect.sleep(Duration.millis(delay)));
    }
  });

  // Untraced: it almost always finds every console as it should be.
  const check = Effect.fnUntraced(function* (views: ReadonlyMap<Ids.UnitId, UnitView>) {
    for (const unitId of new Set([...views.keys(), ...wakes.keys()])) {
      if (yield* isSettled(unitId, views.get(unitId))) continue;
      const woken = wakes.get(unitId) ?? Latch.makeUnsafe(false);
      wakes.set(unitId, woken);
      yield* woken.open;
      yield* Background.run(loops, unitId, { onlyIfMissing: true })(loop(unitId, woken));
    }
  });

  yield* reconciler.changes.pipe(Loops.each(check), Background.forkScoped);
  if (recheckEvery !== null) {
    yield* Effect.sleep(recheckEvery).pipe(
      Effect.andThen(Effect.flatMap(reconciler.views, check)),
      Loops.forever,
      Background.forkScoped,
    );
  }
});

export const layerWith = (options: Options = {}) => Layer.effectDiscard(follow(options));
export const layer = layerWith();
