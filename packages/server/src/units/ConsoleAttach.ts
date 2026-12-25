/**
 * Keeps the console broker attached to every unit's active run and detached when runs end.
 *
 * Attaches whenever the runtime view shows a running container not already attached by `StartUnit`,
 * retries failed attaches with capped backoff without affecting the server, and reconciles on a
 * timer to recover from dropped attach streams.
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
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type { UnitRun, UnitView } from "./reconciler/UnitViews.ts";
import { UnitReconciler } from "./UnitReconciler.ts";

const SETTLE_TIMEOUT = Duration.seconds(30);
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30_000;
const RECHECK_EVERY = Duration.seconds(30);

interface Options {
  /** Periodic re-reconcile interval; `null` disables the background loop. */
  readonly recheckEvery?: Duration.Duration | null;
}

/**
 * Follows the units for as long as the node runs, so it has no span: what it does each time starts
 * its own trace, or every settle and recheck would join one endless trace.
 */
const OWN_TRACE = { root: true };

/**
 * Runs one isolated settle worker per unit so a wedged attach never blocks other units. Concurrent
 * view updates mark the unit dirty so the worker re-settles before exiting.
 */
const follow = Effect.fnUntraced(function* (options: Options) {
  const reconciler = yield* UnitReconciler;
  const broker = yield* ConsoleBroker;
  const logger = yield* Logger;
  const scope = yield* Effect.scope;
  const attached = new Set<Ids.UnitId>();
  const dirty = new Set<Ids.UnitId>();
  const running = new Set<Ids.UnitId>();
  const failures = new Map<Ids.UnitId, { readonly run: string; readonly count: number }>();
  const retries = yield* FiberMap.make<Ids.UnitId>();

  const matches = (
    active: Option.Option<{ readonly containerId: ContainerId; readonly generation: number }>,
    run: UnitRun,
  ) =>
    Option.isSome(active) &&
    active.value.containerId === run.containerId &&
    active.value.generation === run.generation;

  const retryLater = (unitId: Ids.UnitId, run: UnitRun) =>
    Effect.suspend(() => {
      const key = `${run.containerId}:${run.generation}`;
      const previous = failures.get(unitId);
      const count = previous?.run === key ? previous.count + 1 : 1;
      failures.set(unitId, { run: key, count });
      const delay = Duration.millis(Math.min(RETRY_BASE_MS * 2 ** (count - 1), RETRY_MAX_MS));
      return delay.pipe(
        Effect.sleep,
        Effect.andThen(kick(unitId)),
        Background.run(retries, unitId),
        Effect.asVoid,
      );
    });

  const attach = (unitId: Ids.UnitId, run: UnitRun) =>
    broker.attach(unitId, ContainerId.make(run.containerId), run.generation).pipe(
      Effect.andThen(
        Effect.sync(() => {
          attached.add(unitId);
          failures.delete(unitId);
        }),
      ),
      Effect.catch((error) =>
        Effect.andThen(
          logger.emit("console.attach.failed", { unitId, reason: error._tag }, "warn"),
          retryLater(unitId, run),
        ),
      ),
    );

  const detach = (unitId: Ids.UnitId) =>
    Effect.andThen(
      Effect.sync(() => attached.delete(unitId)),
      broker.detach(unitId),
    );

  // While starting, `StartUnit` owns the pre-start console attach.
  const starting = (unit: UnitView | undefined) => unit?.starting === true;

  const settleUnit = Effect.fn(
    "ConsoleAttach.settleUnit",
    OWN_TRACE,
  )(function* (unitId: Ids.UnitId) {
    const views = yield* reconciler.views;
    const unit = views.get(unitId);
    const run = unit?.run ?? null;
    const active = yield* broker.active(unitId);
    if (starting(unit)) return;
    if (run === null) {
      failures.delete(unitId);
      yield* FiberMap.remove(retries, unitId);
      if (attached.has(unitId) || Option.isSome(active)) yield* detach(unitId);
      return;
    }
    if (matches(active, run)) attached.add(unitId);
    else yield* attach(unitId, run);
  });

  const nextDirty = (unitId: Ids.UnitId) =>
    Effect.sync(() => {
      if (dirty.delete(unitId)) return true;
      running.delete(unitId);
      return false;
    });

  const onTimeout = Effect.fn(
    "ConsoleAttach.onTimeout",
    OWN_TRACE,
  )(function* (unitId: Ids.UnitId) {
    yield* logger.emit("console.attach.failed", { unitId, reason: "timeout" }, "warn");
    const views = yield* reconciler.views;
    const run = views.get(unitId)?.run ?? null;
    if (run !== null) yield* retryLater(unitId, run);
  });

  const worker = (unitId: Ids.UnitId): Effect.Effect<void> =>
    Effect.flatMap(nextDirty(unitId), (more) =>
      more
        ? settleUnit(unitId).pipe(
            Effect.timeoutOption(SETTLE_TIMEOUT),
            Effect.flatMap((settled) => (Option.isSome(settled) ? Effect.void : onTimeout(unitId))),
            Effect.andThen(Effect.suspend(() => worker(unitId))),
          )
        : Effect.void,
    );

  const kick = (unitId: Ids.UnitId): Effect.Effect<void> =>
    Effect.suspend(() => {
      dirty.add(unitId);
      if (running.has(unitId)) return Effect.void;
      running.add(unitId);
      const guarded = worker(unitId).pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            running.delete(unitId);
          }),
        ),
      );
      return Effect.asVoid(Background.forkIn(scope)(guarded));
    });

  // Untraced: it runs a few times every 30 s and almost always finds every console as it should
  // be. What it kicks off traces itself (`settleUnit`).
  const reconcile = Effect.fnUntraced(function* (views: ReadonlyMap<Ids.UnitId, UnitView>) {
    for (const [unitId, unit] of views) {
      if (starting(unit)) continue;
      const run = unit.run;
      const active = yield* broker.active(unitId);
      if (run === null ? Option.isSome(active) : !matches(active, run)) yield* kick(unitId);
    }
    for (const unitId of attached) {
      if ((views.get(unitId)?.run ?? null) === null) yield* kick(unitId);
    }
  });

  yield* reconciler.changes.pipe(Loops.each(reconcile), Background.forkScoped);
  if (options.recheckEvery !== null) {
    const every = options.recheckEvery ?? RECHECK_EVERY;
    yield* Effect.sleep(every).pipe(
      Effect.andThen(Effect.flatMap(reconciler.views, reconcile)),
      Loops.forever,
      Background.forkScoped,
    );
  }
});

export const layerWith = (options: Options = {}) => Layer.effectDiscard(follow(options));
export const layer = layerWith();
