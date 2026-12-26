import { Ids } from "@alloco/contract";
import { Logger } from "@alloco/core/observability/Logger.ts";
import type { EngineFailure } from "@alloco/runtime/engine/EngineErrors.ts";
import type { Freezer } from "@alloco/runtime/engine/EngineTypes.ts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { Forbidden } from "#access/AccessErrors.ts";
import type { ReadFailure, RunFailure } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import type { OperationUnitHold } from "#ops/Holds.ts";
import { OperationBusy } from "#ops/OperationErrors.ts";
import type { Usage } from "#storage/VolumeService.ts";
import { Conflict, type NotFound, type StoreFailure } from "#store/StoreErrors.ts";

import { type Strays, makeAdoption } from "./reconciler/Adoption.ts";
import { makeUnitContainers } from "./reconciler/ContainerInspection.ts";
import { makeEngineWatch } from "./reconciler/EngineEvents.ts";
import { makeOperationPower } from "./reconciler/OperationPower.ts";
import { makePowerActions } from "./reconciler/PowerActions.ts";
import { makePowerIntents } from "./reconciler/PowerIntents.ts";
import { makeReadinessChecks } from "./reconciler/ReadinessChecks.ts";
import { makeReconcilerState } from "./reconciler/ReconcilerState.ts";
import { type StartFailure, makeUnitStarts } from "./reconciler/StartAdmission.ts";
import * as Supervision from "./reconciler/Supervision.ts";
import { makeUnitLoops } from "./reconciler/UnitLoops.ts";
import { makeUnitPasses } from "./reconciler/UnitPasses.ts";
import type { UnitView, Activity } from "./reconciler/UnitViews.ts";
import * as UnitProbes from "./UnitProbes.ts";

type PowerFailure = ReadFailure<Forbidden | NotFound> | RunFailure<StartFailure> | StartFailure;

interface Holder {
  readonly operationId: Ids.OperationId | null;
}

type StartOutcome =
  | { readonly _tag: "started"; readonly runId: Ids.RunId; readonly containerId: string }
  | { readonly _tag: "alreadyRunning" };

interface Shape {
  /**
   * Loads the SQLite state and starts watching the engine; later calls only re-watch if needed.
   * Every call wakes every unit it knows: the node's periodic pass relies on it. Only the first
   * gathers the automatic starts, so that they go by rank.
   */
  readonly boot: Effect.Effect<void, StoreFailure>;
  /** `boot`, gathering every automatic start again: the engine is back. */
  readonly engineBack: Effect.Effect<void, StoreFailure>;
  /**
   * `power.start`: marks the unit wanted running and admits it; it starts in the background.
   * Returns the run it found running, `null` when its run opens later.
   */
  readonly start: (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
  ) => Effect.Effect<Ids.RunId | null, PowerFailure>;
  /** `power.stop`: marks the unit wanted stopped and returns once its container has stopped. */
  readonly stop: (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
  ) => Effect.Effect<void, PowerFailure>;
  /**
   * `power.restart`: stops and starts the unit, returning once the start has run with the run it
   * opened or adopted.
   */
  readonly restart: (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
  ) => Effect.Effect<Ids.RunId | null, PowerFailure>;
  /**
   * "Start anyway": lets a waiting start go ahead once, before its `Starts after` servers are
   * running. Refused unless the unit is waiting.
   */
  readonly cancelWait: (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
  ) => Effect.Effect<void, RunFailure<Conflict> | StoreFailure>;
  /** Starts a unit held by `by` (or by nobody) without waiting for its dependencies to run. */
  readonly startFor: (unitId: Ids.UnitId, by: Holder) => Effect.Effect<StartOutcome, StartFailure>;
  /**
   * Starts each of `unitIds` in `Starts after` order, like `startFor`. Returns the failure for each
   * unit that did not start, `null` for those that run.
   */
  readonly startAllFor: (
    unitIds: ReadonlyArray<Ids.UnitId>,
    by: Holder,
  ) => Effect.Effect<ReadonlyMap<Ids.UnitId, string | null>, StoreFailure>;
  readonly stopFor: (
    hold: OperationUnitHold,
    options: { readonly reason: string; readonly wanted?: "stopped" },
  ) => Effect.Effect<void, StartFailure>;
  readonly restartFor: (hold: OperationUnitHold) => Effect.Effect<void, StartFailure>;
  /**
   * Runs `use` with the given runs of the held units paused, for `atMost` in all: `None` once
   * that is over. However it ends, interrupted too, each container runs again before anything else
   * happens, and an unready run gets the time it lost back.
   */
  readonly whilePaused: <A, E, R>(
    holds: ReadonlyArray<{ readonly hold: OperationUnitHold; readonly freezer: Freezer }>,
    atMost: Duration.Input,
    use: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E | EngineFailure | StoreFailure | OperationBusy, R>;
  /** Pauses the unit for good, as whoever had paused it before the operation left it. */
  readonly pauseFor: (
    hold: OperationUnitHold,
  ) => Effect.Effect<void, EngineFailure | StoreFailure | OperationBusy>;
  /** Unpauses the unit's paused container, under the unit's lock. */
  readonly unpauseFor: (unitId: Ids.UnitId) => Effect.Effect<void, EngineFailure | StoreFailure>;
  /** The unit's project bridge network, created on first use. */
  readonly ensureNetwork: (
    unitId: Ids.UnitId,
  ) => Effect.Effect<void, Conflict | EngineFailure | StoreFailure>;
  readonly retired: (unitId: Ids.UnitId) => Effect.Effect<void>;
  /**
   * Stops a unit over its soft disk limit with that reason, leaving it wanted running. Does nothing
   * once the `measured` run has ended or no volume is over the cap it has now.
   */
  readonly stopForDiskLimit: (
    unitId: Ids.UnitId,
    runId: Ids.RunId,
    measured: ReadonlyArray<Usage>,
  ) => Effect.Effect<void, StartFailure | OperationBusy>;
  /** A sample of the run's cgroup `oom_kill` count. */
  readonly oomSample: (sample: {
    readonly containerId: string;
    readonly generation: number;
    readonly oomKill: number;
  }) => Effect.Effect<void>;
  readonly view: (unitId: Ids.UnitId) => Effect.Effect<Option.Option<UnitView>>;
  readonly views: Effect.Effect<ReadonlyMap<Ids.UnitId, UnitView>>;
  /** The current views, then every change to them. */
  readonly changes: Stream.Stream<ReadonlyMap<Ids.UnitId, UnitView>>;
  /** Runs a pass for every unit now and returns once all have run. */
  readonly reconcileAll: Effect.Effect<void>;
  /** Runs a pass for the unit now and returns once it has run. */
  readonly reconcile: (unitId: Ids.UnitId) => Effect.Effect<void>;
  /**
   * Schedules a pass for the unit without waiting. Repeated wakes before it runs coalesce into one.
   */
  readonly wake: (unitId: Ids.UnitId) => Effect.Effect<void>;
  /**
   * The scheduled light check: refreshes the views, lists the engine's containers once for strays,
   * and wakes the servers the refresh found. The `boot` before it wakes every other one, so a
   * missed event or wake waits one pass at most.
   */
  readonly sweep: Effect.Effect<void>;
  /** Hands out the free start slots again: the node's limit on automatic starts changed. */
  readonly dispatch: Effect.Effect<void>;
  /**
   * Whether the starts this process's boot owes are still to come or under way: a unit that was
   * wanted running as the boot first read the store has had no pass succeed yet, waits for the
   * units it starts after or for a start slot, or holds a slot for a run that is not ready. No
   * other unit counts, and neither does a start owed later. `true` until that first read; once
   * every such unit is through it stays `false`.
   */
  readonly startsPending: Effect.Effect<boolean>;
  readonly strays: Effect.Effect<Strays>;
  readonly activity: Effect.Effect<PubSub.Subscription<Activity>, never, Scope.Scope>;
}

export class UnitReconciler extends Context.Service<UnitReconciler, Shape>()(
  "alloco/units/UnitReconciler",
) {}

export interface Options {
  /** How a `tcp` or `http` readiness check asks the unit; the node's own sockets by default. */
  readonly probe?: UnitProbes.Probe | undefined;
}

const make = Effect.fn("UnitReconciler.make")(function* (options: Options = {}) {
  const logger = yield* Logger;
  const {
    tell,
    memories,
    memoryOf,
    startOf,
    pauses,
    admittedRuns,
    startedBy,
    recordFor,
    wakeWaiting,
    starting,
    refreshView,
    takeUnseen,
    forget,
    engineNow,
    owed,
    unitLocks,
    failures,
    arm,
    queue,
    wakeQueue,
    timers,
    views,
    unseen,
    refreshAll,
    addUnseen,
    activity,
  } = yield* makeReconcilerState({ wake: (unitId): Effect.Effect<void> => wake(unitId) });
  const { stopContainer, inspect, runningContainer, unitContainer } = yield* makeUnitContainers;
  const { startAction, spanOf, startFailed, starter } = yield* makeUnitStarts({
    memories,
    memoryOf,
    admittedRuns,
    startedBy,
    recordFor,
    wakeWaiting,
    tell,
    starting,
    refreshView,
  });
  const { probing } = yield* makeReadinessChecks({
    options,
    memoryOf,
    memories,
    recordFor,
    wakeWaiting,
    wake: (unitId): Effect.Effect<void> => wake(unitId),
  });
  const { runPass, pass, tryPass } = yield* makeUnitPasses({
    tell,
    wake: (unitId): Effect.Effect<void> => wake(unitId),
    stopContainer,
    startAction,
    probing,
    takeUnseen,
    memoryOf,
    startOf,
    pauses,
    forget,
    inspect,
    engineNow,
    recordFor,
    spanOf,
    startFailed,
    memories,
    wakeWaiting,
    owed,
    unitLocks,
    failures,
    arm,
    queue,
  });
  const { wake, quiesced, loops, ensureLoop } = yield* makeUnitLoops({
    wakeQueue,
    timers,
    runPass,
    unitLocks,
  });
  const { admit, prepareStop, settleStop, startNow } = yield* makePowerIntents({
    admittedRuns,
    memories,
    memoryOf,
    startOf,
    startedBy,
    refreshView,
    stopContainer,
    pass,
    arm,
    wakeWaiting,
    startAction,
  });
  const { start, stop, restart, cancelWait } = yield* makePowerActions({
    views,
    quiesced,
    starter,
    admit,
    refreshView,
    memories,
    memoryOf,
    runningContainer,
    prepareStop,
    settleStop,
    startNow,
  });
  const {
    startFor,
    startAllFor,
    stopFor,
    restartFor,
    whilePaused,
    pauseFor,
    unpauseFor,
    stopForDiskLimit,
  } = yield* makeOperationPower({
    quiesced,
    startNow,
    unitContainer,
    unitLocks,
    memories,
    memoryOf,
    pauses,
    recordFor,
    wakeWaiting,
    wake,
    runningContainer,
    prepareStop,
    settleStop,
  });
  const { watchEngine } = yield* makeEngineWatch({
    tell,
    memories,
    memoryOf,
    unseen,
    wake,
    engineNow,
    views,
    queue,
  });
  const { boot, engineBack, reconcileAll, sweep, startsPending, strays } = yield* makeAdoption({
    refreshAll,
    views,
    owed,
    addUnseen,
    watchEngine,
    queue,
    wake,
    tryPass,
    ensureLoop,
  });

  const retired: Shape["retired"] = (unitId) =>
    FiberMap.remove(loops, unitId).pipe(
      Effect.andThen(forget(unitId)),
      // A unit that started after this one waits for it no longer.
      Effect.andThen(wakeWaiting),
    );

  const oomSample: Shape["oomSample"] = Effect.fn("UnitReconciler.oomSample")(function* (sample) {
    const current = yield* SubscriptionRef.get(views);
    const unit = Arr.findFirst(
      Array.from(current.values()),
      (view) => view.run?.containerId === sample.containerId,
    );
    if (Option.isNone(unit)) return;
    const unitId = unit.value.unitId;
    const before = memoryOf(unitId);
    const after = Supervision.oomSampled(before, sample);
    memories.set(unitId, after);
    const fresh =
      !Supervision.oomCounted(before, sample.containerId, sample.generation) &&
      Supervision.oomCounted(after, sample.containerId, sample.generation);
    if (fresh) {
      yield* logger.emit("unit.oom", { unitId, source: "cgroup" }, "warn");
      yield* tell({ _tag: "oomEvidence", unitId, source: "cgroup" });
    }
  });

  return UnitReconciler.of({
    boot,
    engineBack,
    start,
    stop,
    restart,
    cancelWait,
    startFor,
    startAllFor,
    stopFor,
    restartFor,
    whilePaused,
    pauseFor,
    unpauseFor,
    ensureNetwork: starter.ensureNetwork,
    retired,
    stopForDiskLimit,
    oomSample,
    view: (unitId) =>
      Effect.map(SubscriptionRef.get(views), (current) =>
        Option.fromNullishOr(current.get(unitId)),
      ),
    views: SubscriptionRef.get(views),
    changes: SubscriptionRef.changes(views),
    reconcileAll,
    reconcile: (unitId) => Effect.andThen(runPass(unitId), ensureLoop(unitId)),
    wake,
    sweep,
    dispatch: queue.grant,
    startsPending,
    strays: Ref.get(strays),
    activity: PubSub.subscribe(activity),
  });
});

export const layer = (options?: Options) => Layer.effect(UnitReconciler, make(options));
