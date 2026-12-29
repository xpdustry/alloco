/**
 * Keeps each server as its owner wants it. A pass (`reconciler/Decisions.ts`) compares what SQLite
 * wants with the container that runs, records what changed and takes at most one action. Each
 * server has a loop that passes when woken or when its timer is due. Power actions stop that loop,
 * record what is wanted, act, and let the loop go on.
 */
import { Events, Ids } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import * as Metrics from "@alloco/core/observability/Metrics.ts";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import { ContainerId, type Freezer } from "@alloco/runtime/engine/EngineTypes.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as FiberMap from "effect/FiberMap";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { Authorizer } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import * as AppliedContainers from "#catalog/AppliedContainers.ts";
import { startRounds } from "#catalog/StartDependencyGraph.ts";
import { edges } from "#catalog/UnitRows.ts";
import * as Alerts from "#ops/Alerts.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import { appendHistory } from "#ops/HistoryEntries.ts";
import * as Holds from "#ops/Holds.ts";
import * as Locks from "#ops/Locks.ts";
import { OperationBusy } from "#ops/OperationErrors.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import { requireComplete } from "#storage/VolumeRows.ts";
import { stillOverCap, type Usage } from "#storage/Volumes.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Conflict } from "#store/StoreErrors.ts";
import type { Tx } from "#store/WriteSql.ts";

import { EngineAvailability } from "./EngineAvailability.ts";
import * as EngineTime from "./EngineTime.ts";
import * as GracefulStop from "./GracefulStop.ts";
import { DISK_LIMIT_CAUSE, NOT_ENOUGH_BUDGET } from "./reconciler/Causes.ts";
import * as Decisions from "./reconciler/Decisions.ts";
import * as ReconcileRows from "./reconciler/ReconcileRows.ts";
import { SYSTEM, type UnitView } from "./reconciler/ReconcileRows.ts";
import * as StartSlots from "./reconciler/StartSlots.ts";
import * as Supervision from "./reconciler/Supervision.ts";
import * as StartContainer from "./StartContainer.ts";
import { describeOverCap, overCapOf } from "./UnitErrors.ts";
import * as UnitProbes from "./UnitProbes.ts";

export type { UnitRun, UnitView } from "./reconciler/ReconcileRows.ts";

export interface Options {
  /** How a `tcp` or `http` readiness check asks the unit; the node's own sockets by default. */
  readonly probe?: UnitProbes.Probe | undefined;
}

type LockedUnit<S> = Lease.Locked<typeof LockOrder.Locks.unit, Ids.UnitId, S>;

interface By {
  readonly actor: string;
  readonly operationId: Ids.OperationId | null;
}

interface Stop extends By {
  readonly reason: string;
  /** What the unit is wanted to be after it; `null` leaves that as it is. */
  readonly wanted: "running" | "stopped" | null;
  readonly containerId: string | null;
}

/** An inspection waits for the container's lock while a start holds it. */
const INSPECT_TIMEOUT = Duration.seconds(5);
const EVENTS_OPEN_TIMEOUT = Duration.seconds(5);
/** A pass that failed is tried again after 1 s, doubling up to 30 s. */
const RETRY_MS = { base: 1000, max: 30_000 } as const;
const STORE_REFUSING = "Can't save changes: storage is refusing writes.";
const HEALTH_STATUS = "health_status: ";
/** Container events that may change what runs. */
const WAKES: ReadonlySet<string> = new Set([
  "create",
  "start",
  "die",
  "pause",
  "unpause",
  "destroy",
]);

const isUnitId = Schema.is(Ids.UnitId);
const isEventScope = Schema.is(Events.EventScope);

const now = Clock.clockWith((clock) =>
  Effect.sync((): Decisions.Now => ({
    wall: clock.currentTimeMillisUnsafe(),
    mono: Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n),
  })),
);

const notStartable = (detail: string) => Conflict.make({ code: "unit_not_startable", detail });
const gone = () => notStartable("The server no longer exists.");

const causeOf = (error: { readonly _tag: string; readonly message: string }) => {
  if (error._tag === "BudgetExceeded") return NOT_ENOUGH_BUDGET;
  if (error._tag === "DiskLimitExceeded") return DISK_LIMIT_CAUSE;
  return Str.isNonEmpty(error.message) ? error.message : "The start failed.";
};

const namesOf = (over: ReadonlyArray<Usage>) =>
  Arr.join(
    Arr.map(over, (usage) => describeOverCap(overCapOf(usage))),
    "; ",
  );

const ownTrace = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.withSpan("UnitReconciler.wakePass", { root: true }),
    Effect.withTracerEnabled(true),
  );

const make = Effect.fn("UnitReconciler.make")(function* (options: Options = {}) {
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const engine = yield* Engine;
  const logger = yield* Logger;
  const authorizer = yield* Authorizer;
  const managed = yield* ManagedFiles;
  const enginePhase = yield* EngineAvailability;
  const broker = yield* Effect.serviceOption(ConsoleBroker);
  const graceful = yield* GracefulStop.make;
  const starter = yield* StartContainer.make();
  const readinessOf = UnitProbes.make(broker, options.probe ?? UnitProbes.live);

  const eventsEnded = yield* PubSub.unbounded<void>();
  const views = yield* SubscriptionRef.make<ReadonlyMap<Ids.UnitId, UnitView>>(new Map());
  const loops = yield* FiberMap.make<Ids.UnitId>();
  const unitLocks = Lease.keyed(LockOrder.Locks.unit);

  const memories = new Map<Ids.UnitId, Supervision.Memory>();
  const wakes = new Map<Ids.UnitId, Latch.Latch>();
  /** When each unit's next pass is due, in monotonic milliseconds. */
  const timers = new Map<Ids.UnitId, number>();
  const failures = new Map<Ids.UnitId, number>();
  const slots = StartSlots.make();
  /** Whether a pass has kept slots for every unit wanted running since the engine is back. */
  let gathered = false;
  /** Units whose start has attached the console and not recorded the run yet. */
  const starting = new Set<Ids.UnitId>();
  /** Units whose last change the store refused. */
  const refusing = new Set<Ids.UnitId>();
  /** The units this boot found wanted running and has not started yet; `null` until it looked. */
  let owed: Set<Ids.UnitId> | null = null;

  const memoryOf = (unitId: Ids.UnitId) => memories.get(unitId) ?? Supervision.EMPTY;

  const viewsNow = (rows: Effect.Success<ReturnType<typeof ReconcileRows.views>>) =>
    Arr.map(rows, (row): readonly [Ids.UnitId, UnitView] => [
      row.unitId,
      {
        ...row,
        starting: starting.has(row.unitId),
        ...(refusing.has(row.unitId) ? { cause: STORE_REFUSING } : {}),
      },
    ]);

  /** Reads the unit's view again; if the store cannot be read, keeps the last one. */
  const refreshView = (unitId: Ids.UnitId) =>
    readDb.read(ReconcileRows.views(unitId)).pipe(
      Effect.flatMap((rows) =>
        SubscriptionRef.update(views, (current) => {
          const next = new Map(current);
          next.delete(unitId);
          return new Map([...next, ...viewsNow(rows)]);
        }),
      ),
      Effect.ignore,
    );

  const refreshAll = Effect.flatMap(readDb.read(ReconcileRows.views()), (rows) =>
    SubscriptionRef.set(views, new Map(viewsNow(rows))),
  );

  const latchOf = (unitId: Ids.UnitId) => {
    const latch = wakes.get(unitId) ?? Latch.makeUnsafe(false);
    wakes.set(unitId, latch);
    return latch;
  };

  const arm = (unitId: Ids.UnitId, at: number | null) =>
    Effect.sync(() => {
      if (at === null) timers.delete(unitId);
      else timers.set(unitId, at);
    });

  /** Lives as long as its unit, so it has no span: each pass that acts starts its own trace. */
  const loop = Effect.fnUntraced(function* (unitId: Ids.UnitId) {
    const woken = latchOf(unitId);
    while (true) {
      const due = timers.get(unitId);
      const { mono } = yield* now;
      if (due === undefined) yield* woken.await;
      else if (due > mono) {
        yield* Effect.raceFirst(woken.await, Effect.sleep(Duration.millis(due - mono)));
      }
      yield* woken.close;
      if (!(yield* runPass(unitId, true).pipe(Effect.withTracerEnabled(false)))) return;
    }
  });

  /** Asks for a pass over the unit. Several before it runs make one. */
  const wake = (unitId: Ids.UnitId): Effect.Effect<void> =>
    Effect.suspend(() => latchOf(unitId).open).pipe(
      Effect.andThen(
        Background.run(loops, unitId, { onlyIfMissing: true, startImmediately: false })(
          loop(unitId),
        ),
      ),
      Effect.asVoid,
    );

  const wakeWhere = (wanted: (unit: UnitView) => boolean) =>
    Effect.flatMap(SubscriptionRef.get(views), (current) =>
      Effect.forEach(
        Arr.filter(Array.from(current.values()), wanted),
        (unit) => wake(unit.unitId),
        { concurrency: 1, discard: true },
      ),
    );
  const wakeAll = wakeWhere(() => true);
  const wakeQueued = Effect.suspend(() =>
    Effect.forEach([...slots.waiting.keys()], wake, { concurrency: 1, discard: true }),
  );
  /** What just changed may be what a waiting unit waited for, shown as waiting yet or not. */
  const wakeWaiting = Effect.andThen(
    wakeWhere((unit) => unit.state === "waiting"),
    wakeQueued,
  );

  /** Runs `effect` with the unit's loop stopped, any pass interrupted, then lets the loop go on. */
  const quiesced = <A, E>(
    unitId: Ids.UnitId,
    effect: Lease.Use<typeof LockOrder.Locks.unit, Ids.UnitId, A, E>,
  ) =>
    Effect.andThen(FiberMap.remove(loops, unitId), unitLocks.withKey(unitId, effect)).pipe(
      Effect.ensuring(wake(unitId)),
    );

  const forget = (unitId: Ids.UnitId) =>
    Effect.sync(() => {
      const { taken, waiting } = slots;
      for (const kept of [memories, wakes, timers, failures, taken, waiting, starting, refusing]) {
        kept.delete(unitId);
      }
      owed?.delete(unitId);
    }).pipe(Effect.andThen(refreshView(unitId)), Effect.andThen(wakeWaiting));

  /** Commits `body` and its events, then shows it. A store that refuses it shows as the cause. */
  const recordFor = <E extends { readonly _tag: string }>(
    unitId: Ids.UnitId,
    body: Effect.Effect<ReadonlyArray<Events.EventDraft>, E, Tx>,
  ) =>
    commits.commit(Effect.map(body, (events) => ({ result: undefined, events }))).pipe(
      Effect.tap(() => Effect.sync(() => refusing.delete(unitId))),
      Effect.tapError((error) =>
        Effect.sync(() => {
          if (error._tag !== "BudgetExceeded") refusing.add(unitId);
        }),
      ),
      Effect.ensuring(refreshView(unitId)),
    );

  const containerOf = (unitId: Ids.UnitId) => AppliedContainers.inspect(engine, readDb, unitId);

  const inspect = (unitId: Ids.UnitId) =>
    containerOf(unitId).pipe(
      Effect.timeoutOrElse({
        duration: INSPECT_TIMEOUT,
        orElse: () =>
          Effect.fail(EngineOffline.make({ operation: "inspect container", cause: "timed out" })),
      }),
      Effect.map((found): Decisions.ObservedContainer | null =>
        found === null
          ? null
          : {
              ...found.state,
              containerId: found.id,
              startedAt: EngineTime.nanos(found.state.startedAt),
              finishedAt: found.state.running ? null : EngineTime.nanos(found.state.finishedAt),
              exitCode: found.state.running ? null : found.state.exitCode,
              staleManagedBind: found.mounts.some(
                (mount) => mount.type === "bind" && !managed.ownsSource(unitId, mount.source),
              ),
            },
      ),
    );

  const runningContainer = (unitId: Ids.UnitId) =>
    Effect.map(inspect(unitId), (seen) => (seen?.running === true ? seen.containerId : null));

  const stopContainer = Effect.fn("UnitReconciler.stopContainer")(function* <S>(
    unit: LockedUnit<S>,
    containerId: string,
  ) {
    const id = ContainerId.make(containerId);
    const unitId = yield* unit.value;
    yield* graceful.stop(unitId, id);
    const after = yield* engine
      .inspectContainer(id)
      .pipe(Effect.asSome, Effect.catchTags({ EngineNotFound: () => Effect.succeedNone }));
    if (Option.exists(after, (container) => container.state.running)) {
      yield* engine.killContainer(id).pipe(Effect.catchTags({ EngineConflict: () => Effect.void }));
    }
  });

  const spanOf =
    (unitId: Ids.UnitId) => (run: { readonly containerId: string; readonly generation: number }) =>
      Option.getOrNull(
        Option.flatMapNullishOr(broker, (found) =>
          found.runLines(unitId, run.containerId, run.generation),
        ),
      );

  /** A start that ran nothing: records why, tells who asked, and tries again later. */
  const startFailed = Effect.fn("UnitReconciler.startFailed")(function* (
    unitId: Ids.UnitId,
    operationId: Ids.OperationId | null,
    error: { readonly _tag: string; readonly message: string },
  ) {
    const reason = causeOf(error);
    const { wall, mono } = yield* now;
    const actor = memoryOf(unitId).manual;
    memories.set(unitId, Supervision.startFailed(memoryOf(unitId), mono));
    slots.taken.delete(unitId);
    yield* recordFor(
      unitId,
      Effect.gen(function* () {
        const state = yield* ReconcileRows.writeState(
          unitId,
          { state: "stopped", cause: reason },
          wall,
        );
        const verb = "unit.start.failed";
        const entry = { unitId, actor: SYSTEM, verb, detail: { reason }, at: wall } as const;
        const filed = yield* appendHistory({ ...entry, operationId });
        if (actor === null || !actor.startsWith("person:") || !isEventScope(actor)) {
          return [...state, filed];
        }
        const told: Events.EventDraft = {
          type: verb,
          at: DateTime.makeUnsafe(wall),
          scope: actor,
          resourceId: unitId,
          revision: null,
          data: { reason, actor },
        };
        return [...state, filed, told];
      }),
    ).pipe(Effect.ignore);
    yield* logger.emit("unit.start.failed", { unitId, reason, error: error._tag }, "error");
    yield* wakeWaiting;
  });

  /** Starts the unit's container and records its run. Its memory has its readiness deadline. */
  const launch = Effect.fn("UnitReconciler.launch")(function* <S>(
    unit: LockedUnit<S>,
    read: ReconcileRows.Read,
    start: {
      readonly reuse: boolean;
      readonly applies: boolean;
      readonly operationId: Ids.OperationId | null;
    },
  ) {
    const unitId = yield* unit.value;
    const generation = read.rows.generation + 1;
    const setStarting = (on: boolean) =>
      Effect.andThen(
        Effect.sync(() => (on ? starting.add(unitId) : starting.delete(unitId))),
        refreshView(unitId),
      );
    const { reuse, operationId } = start;
    const launched = yield* starter.preflight(unitId).pipe(
      Effect.andThen(
        starter.start(unitId, { reuse, operationId, generation, starting: setStarting }),
      ),
      Effect.tapError((error) => startFailed(unitId, operationId, error)),
    );
    // It ran already.
    if (launched.engineStartedAt === null) return yield* setStarting(false);
    const { containerId, engineStartedAt } = launched;
    const runId = memoryOf(unitId).promised ?? (yield* Ids.make("run"));
    const { wall, mono } = yield* now;
    const ready = (reuse ? read.readiness : read.savedReadiness).type === "running";
    const readyBy = wall - mono + (memoryOf(unitId).readyBy ?? mono);
    const span = spanOf(unitId)({ containerId, generation });
    const run = { runId, containerId, generation, engineStartedAt, span, ready, readyBy };
    yield* recordFor(
      unitId,
      Effect.gen(function* () {
        const opened = yield* ReconcileRows.openRun(unitId, run, wall);
        if (!start.applies) return opened;
        const entry = { unitId, actor: SYSTEM, detail: {}, at: wall };
        const filed = appendHistory({ ...entry, verb: "unit.restarted.applied" });
        return [...opened, yield* filed];
      }),
    ).pipe(Effect.ensuring(setStarting(false)));
    const ran = Supervision.ran(memoryOf(unitId));
    memories.set(unitId, Supervision.seen(ran, containerId, engineStartedAt, mono));
    if (ready) slots.taken.delete(unitId);
    yield* wakeWaiting;
  });

  /** Asks the unready run once. A yes gives back its start slot and wakes who waited for it. */
  const probing = Effect.fn("UnitReconciler.probing")(function* (
    unitId: Ids.UnitId,
    read: ReconcileRows.Read,
  ) {
    const run = read.rows.openRun;
    if (run === null) return;
    const { answer, probeSeq } = yield* readinessOf(unitId, read, run, memoryOf(unitId).probeSeq);
    memories.set(unitId, { ...memoryOf(unitId), probeSeq });
    if (!answer.ok && run.probe?.detail === answer.detail) return;
    const seen = { ready: answer.ok, probe: answer };
    const at = yield* Clock.currentTimeMillis;
    yield* recordFor(unitId, ReconcileRows.recordReadiness(unitId, run.runId, seen, at));
    if (!answer.ok) return;
    slots.taken.delete(unitId);
    yield* wakeWaiting;
    yield* wake(unitId);
  });

  const act = Effect.fnUntraced(function* <S>(
    unit: LockedUnit<S>,
    read: ReconcileRows.Read,
    { action }: Decisions.Plan,
  ) {
    const unitId = yield* unit.value;
    switch (action._tag) {
      case "none":
        return;
      case "probe":
        return yield* probing(unitId, read);
      case "unpause":
        yield* engine.unpauseContainer(ContainerId.make(action.containerId));
        break;
      case "stop":
        yield* stopContainer(unit, action.containerId);
        break;
      case "start":
        yield* Effect.ignore(launch(unit, read, { ...action, operationId: null }));
        break;
    }
    yield* wake(unitId);
  });

  const trace = (
    { row, action, state, close }: Decisions.Plan,
    rows: Decisions.Rows,
    seen: Decisions.ObservedContainer | null,
  ) =>
    logger.emit("unit.reconcile", {
      unitId: rows.unitId,
      row,
      action: action._tag,
      ...(action._tag === "start" ? { reuse: action.reuse, applies: action.applies } : {}),
      runCause: close?.cause ?? null,
      exitCode: close?.exitCode ?? null,
      state: state?.state ?? null,
      cause: state?.cause ?? null,
      containerId: seen?.containerId ?? null,
      running: seen?.running ?? false,
      startedAt: seen?.startedAt?.toString() ?? null,
    });

  /** Decides, and settles the unit's start slot before another unit's pass can take it. */
  const decide = (
    { rows, maxConcurrentStarts }: ReconcileRows.Read,
    seen: Decisions.ObservedContainer | null,
    recovering: boolean,
    clock: Decisions.Now,
    ranks: ReadonlyMap<Ids.UnitId, UnitView>,
  ) => {
    const { unitId } = rows;
    // The first slots go by rank, not to whichever units pass first.
    if (!recovering && !gathered) slots.gather(ranks.values(), clock.mono);
    gathered = !recovering;
    const slot = slots.look(unitId, ranks, maxConcurrentStarts, clock.mono);
    const plan = Decisions.decide(rows, seen, { recovering, ...slot }, memoryOf(unitId), clock);
    return { plan, ...slots.settle(unitId, plan) };
  };

  /**
   * One pass over a locked unit; `null` once the unit is gone. With `observing` it only records
   * what runs, as for a unit an operation holds.
   */
  const pass = Effect.fn("UnitReconciler.pass")(function* <S>(
    unit: LockedUnit<S>,
    { woken = false, observing = false } = {},
  ) {
    const unitId = yield* unit.value;
    const readyByOf = (other: Ids.UnitId) => memoryOf(other).readyBy;
    const found = yield* Effect.flatMap(now, (at) =>
      readDb.read(ReconcileRows.read(unitId, readyByOf, at)),
    );
    if (Option.isNone(found)) {
      yield* forget(unitId);
      return null;
    }
    const read = observing
      ? { ...found.value, rows: { ...found.value.rows, held: true } }
      : found.value;
    const seen = yield* inspect(unitId);
    const ranks = yield* SubscriptionRef.get(views);
    const clock = yield* now;
    // In one step: a phase read earlier could undo what a pass since then gathered.
    const { plan, takes, freed, left } = yield* Effect.map(enginePhase.current, (phase) =>
      decide(read, seen, phase !== "ready", clock, ranks),
    );
    if (left) yield* wakeQueued;
    const holder = seen?.containerId ?? null;
    const quiet = Decisions.isQuiet(plan);
    const records = !quiet || read.unconfirmed || holder !== read.appliedContainerId;
    const rest = Effect.gen(function* () {
      if (records) {
        const runId = yield* Ids.make("run");
        const recording = { read, plan, holder, at: clock.wall, runId, spanOf: spanOf(unitId) };
        const refused = yield* recordFor(unitId, ReconcileRows.record(recording)).pipe(
          Effect.as(null),
          Effect.catchTags({ BudgetExceeded: (error) => Effect.succeed(error) }),
          Effect.onError(() =>
            takes
              ? Effect.sync(() => slots.taken.delete(unitId)).pipe(Effect.andThen(wakeQueued))
              : Effect.void,
          ),
        );
        if (refused !== null) {
          yield* startFailed(unitId, null, refused);
          return { ...plan, wakeAt: memoryOf(unitId).restart.due };
        }
      }
      if (plan.healthy) yield* recordFor(unitId, ReconcileRows.resolveHalt(unitId, clock.wall));
      // Only now: had the record been refused, the next pass must judge the same evidence again.
      memories.set(unitId, plan.memory);
      const moved = plan.readyLate || plan.resumedBy !== null;
      if (freed || plan.state !== null || plan.close !== null || plan.ready || moved) {
        yield* wakeWaiting;
      }
      if (!quiet) yield* trace(plan, read.rows, seen);
      if (plan.action._tag !== "none") yield* Metrics.reconcileAction(plan.action._tag);
      yield* act(unit, read, plan);
      return plan;
    });
    const idle = !records && plan.action._tag === "none";
    return yield* woken && !idle ? ownTrace(rest) : rest;
  }, Metrics.timed(Metrics.reconcileDuration));

  /** A boot's start is through once its unit neither waits nor has a start slot. */
  const settleOwed = (unitId: Ids.UnitId, plan: Decisions.Plan | null) =>
    Effect.sync(() => {
      if (plan === null || (!Decisions.awaitsStart(plan) && !slots.taken.has(unitId))) {
        owed?.delete(unitId);
      }
    });

  /** Runs a pass; `false` once the unit is gone. One that fails is tried again later. */
  const runPass = (unitId: Ids.UnitId, woken = false): Effect.Effect<boolean> =>
    unitLocks
      .withKey(unitId, (unit) => pass(unit, { woken }))
      .pipe(
        Effect.tap((plan) =>
          Effect.sync(() => failures.delete(unitId)).pipe(
            Effect.andThen(arm(unitId, plan?.wakeAt ?? null)),
            Effect.andThen(settleOwed(unitId, plan)),
          ),
        ),
        Effect.map((plan) => plan !== null),
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (slots.waiting.delete(unitId)) yield* wakeQueued;
            const count = failures.get(unitId) ?? 0;
            failures.set(unitId, count + 1);
            const delayMs = Math.min(RETRY_MS.base * 2 ** count, RETRY_MS.max);
            const failed = { unitId, reason: error._tag, delayMs };
            const warned = logger.emit("unit.reconcile.failed", failed, "warn");
            yield* Effect.ignore(ownTrace(Effect.andThen(warned, Effect.fail(error))));
            yield* arm(unitId, (yield* now).mono + delayMs);
            return true;
          }),
        ),
      );

  /** In the caller's transaction: records that the unit is wanted running, within its budget. */
  const admit = Effect.fn("UnitReconciler.admit")(function* (unitId: Ids.UnitId, by: By) {
    const found = yield* ReconcileRows.readUnit(unitId);
    if (Option.isNone(found)) return yield* gone();
    yield* refuseHeld(unitId, by.operationId);
    if (found.value.desiredSpecId === null) {
      return yield* notStartable("This server has no saved configuration to run.");
    }
    yield* requireComplete({ unit: unitId });
    const at = yield* Clock.currentTimeMillis;
    const runId = yield* Ids.make("run");
    yield* ReconcileRows.setWanted(unitId, "running", at);
    yield* BudgetUsage.admitUnit(unitId, found.value.limits);
    const running = yield* ReconcileRows.isRunning(unitId);
    const state = { state: "starting", cause: null } as const;
    const written = running ? [] : yield* ReconcileRows.writeState(unitId, state, at);
    const filed = yield* appendHistory({
      ...by,
      unitId,
      verb: "unit.start",
      detail: {},
      at,
    });
    return {
      result: undefined,
      events: [...written, filed],
      hotUpdates: [
        Effect.sync(() => {
          memories.set(unitId, Supervision.admitted(memoryOf(unitId), by.actor, runId));
          slots.taken.delete(unitId);
        }),
      ],
    };
  });

  const refuseHeld = Effect.fnUntraced(function* (
    unitId: Ids.UnitId,
    operationId: Ids.OperationId | null,
  ) {
    const holder = yield* Holds.holderOf(unitId);
    if (holder !== null && holder !== operationId) {
      return yield* OperationBusy.make({ locks: [Locks.unitLock(unitId)] });
    }
  });

  /** In the caller's transaction: records the stop before anything is signalled. */
  const prepareStop = Effect.fn("UnitReconciler.prepareStop")(function* (
    unitId: Ids.UnitId,
    { reason, wanted, containerId, ...by }: Stop,
  ) {
    const found = yield* ReconcileRows.readUnit(unitId);
    if (Option.isNone(found)) return yield* gone();
    yield* refuseHeld(unitId, by.operationId);
    if (wanted === "running") yield* requireComplete({ unit: unitId });
    if (containerId === null && (yield* ReconcileRows.alreadyStopped(unitId, wanted))) {
      return { result: undefined, events: [] };
    }
    const at = yield* Clock.currentTimeMillis;
    if (containerId !== null) {
      yield* ReconcileRows.recordStopIntent(unitId, { containerId, reason, at });
    }
    if (wanted !== null) yield* ReconcileRows.setWanted(unitId, wanted, at);
    const state = containerId === null ? "stopped" : "stopping";
    const written = yield* ReconcileRows.writeState(unitId, { state, cause: reason }, at);
    const settled = yield* Alerts.settleWaits(at);
    const entry = { ...by, unitId, verb: "unit.stop", detail: { reason }, at } as const;
    const filed = yield* appendHistory(entry);
    return { result: undefined, events: [...written, ...settled, filed] };
  });

  /** After `prepareStop`: stops the container, then a pass records how it ended. */
  const settleStop = Effect.fn("UnitReconciler.settleStop")(function* <S>(
    unit: LockedUnit<S>,
    containerId: string | null,
  ) {
    const unitId = yield* unit.value;
    yield* refreshView(unitId);
    if (containerId !== null) yield* stopContainer(unit, containerId);
    const plan = yield* pass(unit, { observing: true });
    yield* arm(unitId, plan?.wakeAt ?? null);
    yield* wakeWaiting;
  });

  /** Starts the unit now, whatever it starts after, once a run no pass saw end is recorded. */
  const startNow = Effect.fn("UnitReconciler.startNow")(function* <S>(unit: LockedUnit<S>, by: By) {
    const unitId = yield* unit.value;
    yield* pass(unit, { observing: true });
    yield* authorizer.runSystem("start", "power.start", { unit: unitId }, () => admit(unitId, by));
    yield* refreshView(unitId);
    const clock = yield* now;
    const found = yield* readDb.read(ReconcileRows.read(unitId, () => null, clock));
    if (Option.isNone(found)) return yield* gone();
    const { timeoutMs } = found.value.rows.savedReadiness;
    memories.set(unitId, Supervision.starting(memoryOf(unitId), clock.mono, timeoutMs));
    const start = { reuse: false, applies: false, operationId: by.operationId };
    yield* launch(unit, found.value, start);
  });

  /** The run the unit has, or the one its start was promised. */
  const runOf = (unitId: Ids.UnitId) =>
    Effect.map(SubscriptionRef.get(views), (current) => {
      const view = current.get(unitId);
      const running = view?.state === "running" ? view.run?.runId : undefined;
      return running ?? memoryOf(unitId).promised;
    });

  const byCaller = (proof: { readonly actor: PrincipalLoader.Actor }): By => ({
    actor: PrincipalLoader.actorKey(proof.actor),
    operationId: null,
  });

  // Asked first, so that a refused caller learns nothing and interrupts no pass.
  const mayStart = (principal: PrincipalLoader.Principal, unitId: Ids.UnitId) =>
    authorizer
      .admits(principal, [{ action: "power.start", targets: { unit: unitId } }])
      .pipe(Effect.catchTags({ Invalid: Effect.die }));

  /** Marks the unit wanted running; it starts in the background. Returns its run. */
  const start = Effect.fn("UnitReconciler.start")(function* (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
  ) {
    yield* mayStart(principal, unitId);
    return yield* quiesced(unitId, () =>
      starter
        .preflight(unitId)
        .pipe(
          Effect.andThen(
            authorizer.run(principal, "power.start", { unit: unitId }, (proof) =>
              admit(proof.targets.unit, byCaller(proof)),
            ),
          ),
          Effect.andThen(refreshView(unitId)),
          Effect.andThen(wakeWaiting),
          Effect.andThen(runOf(unitId)),
        ),
    );
  });

  /** Lets a waiting start go ahead once, before the servers it starts after are ready. */
  const cancelWait = Effect.fn("UnitReconciler.cancelWait")(function* (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
  ) {
    yield* mayStart(principal, unitId);
    const startAnyway = Effect.sync(() =>
      memories.set(unitId, { ...memoryOf(unitId), startAnyway: true }),
    );
    yield* quiesced(unitId, () =>
      authorizer.run(
        principal,
        "power.start",
        { unit: unitId },
        Effect.fnUntraced(function* (proof) {
          if (!(yield* ReconcileRows.waiting(unitId))) {
            return yield* Conflict.make({
              code: "unit_not_waiting",
              detail: "This server is not waiting for other servers to start.",
            });
          }
          const at = yield* Clock.currentTimeMillis;
          const entry = { ...byCaller(proof), unitId, detail: {}, at };
          const filed = yield* appendHistory({ ...entry, verb: "unit.start.now" });
          return { result: undefined, events: [filed], hotUpdates: [startAnyway] };
        }),
      ),
    );
  });

  /** Marks the unit wanted stopped and returns once its container has stopped. */
  const stop = (principal: PrincipalLoader.Principal, unitId: Ids.UnitId) =>
    quiesced(unitId, (unit) =>
      Effect.gen(function* () {
        const containerId = yield* runningContainer(unitId);
        const asked = { reason: "Stopped.", wanted: "stopped", containerId } as const;
        yield* authorizer.run(principal, "power.stop", { unit: unitId }, (proof) =>
          prepareStop(proof.targets.unit, { ...asked, ...byCaller(proof) }),
        );
        yield* settleStop(unit, containerId);
      }),
    );

  /** Stops and starts the unit, returning once it runs. */
  const restart = (principal: PrincipalLoader.Principal, unitId: Ids.UnitId) =>
    quiesced(unitId, (unit) =>
      Effect.gen(function* () {
        const containerId = yield* runningContainer(unitId);
        // Wanted running before it stops: were the node to die in between, it starts it again.
        const asked = { reason: "Restarting.", wanted: "running", containerId } as const;
        const by = yield* authorizer.run(principal, "power.restart", { unit: unitId }, (proof) =>
          Effect.map(prepareStop(proof.targets.unit, { ...asked, ...byCaller(proof) }), (done) => ({
            ...done,
            result: byCaller(proof),
          })),
        );
        yield* settleStop(unit, containerId);
        yield* startNow(unit, by);
        return yield* runOf(unitId);
      }),
    );

  /** Starts a unit held by `by`, or by nobody, without waiting for its dependencies. */
  const startFor = (
    unitId: Ids.UnitId,
    { operationId }: { readonly operationId: Ids.OperationId | null },
  ) => quiesced(unitId, (unit) => startNow(unit, { operationId, actor: SYSTEM }));

  /** Stops a unit the budget no longer fits, still wanted running: a pass tries it again later. */
  const notEnoughBudget = Effect.fn("UnitReconciler.notEnoughBudget")(function* (
    unitId: Ids.UnitId,
  ) {
    const { wall, mono } = yield* now;
    memories.set(unitId, Supervision.startFailed(memoryOf(unitId), mono));
    const state = { state: "stopped", cause: NOT_ENOUGH_BUDGET } as const;
    yield* recordFor(
      unitId,
      Effect.andThen(
        ReconcileRows.setWanted(unitId, "running", wall),
        ReconcileRows.writeState(unitId, state, wall),
      ),
    ).pipe(Effect.ignore);
    yield* wake(unitId);
    return NOT_ENOUGH_BUDGET;
  });

  /** Starts each unit after those it starts after. Returns why each that did not start did not. */
  const startAllFor = Effect.fn("UnitReconciler.startAllFor")(function* (
    unitIds: ReadonlyArray<Ids.UnitId>,
    by: { readonly operationId: Ids.OperationId | null },
  ) {
    const outcomes = new Map<Ids.UnitId, string | null>();
    const order = yield* readDb.read(edges);
    for (const round of startRounds(unitIds, order)) {
      yield* Effect.forEach(
        round,
        (unitId) =>
          startFor(unitId, by).pipe(
            Effect.as<string | null>(null),
            Effect.catchTags({ BudgetExceeded: () => notEnoughBudget(unitId) }),
            Effect.catch((error) => Effect.succeed(causeOf(error))),
            Effect.map((reason) => outcomes.set(unitId, reason)),
          ),
        { concurrency: "unbounded", discard: true },
      );
    }
    return outcomes;
  });

  const stopFor = (
    hold: Holds.OperationUnitHold,
    options: { readonly reason: string; readonly wanted?: "stopped" },
  ) =>
    quiesced(hold.unitId, (unit) =>
      Effect.gen(function* () {
        const { unitId, operationId } = hold;
        const containerId = yield* runningContainer(unitId);
        const { reason, wanted = null } = options;
        const asked = { reason, wanted, containerId, operationId, actor: SYSTEM };
        yield* authorizer.runSystem("stop", "power.stop", { unit: unitId }, () =>
          Effect.andThen(Holds.recheck(hold), prepareStop(unitId, asked)),
        );
        yield* settleStop(unit, containerId);
      }),
    );

  const restartFor = Effect.fn("UnitReconciler.restartFor")(function* (
    hold: Holds.OperationUnitHold,
  ) {
    yield* readDb.read(requireComplete({ unit: hold.unitId }));
    yield* stopFor(hold, { reason: "Restarting." });
    yield* readDb.read(Holds.recheck(hold));
    yield* startFor(hold.unitId, hold);
  });

  /**
   * Runs `use` with the held units paused, for `atMost` in all: `None` once that is over. However
   * it ends, interrupted too, each container runs again before anything else happens.
   */
  const whilePaused = Effect.fn("UnitReconciler.whilePaused")(function* <A, E, R>(
    holds: ReadonlyArray<{ readonly hold: Holds.OperationUnitHold; readonly freezer: Freezer }>,
    atMost: Duration.Input,
    use: Effect.Effect<A, E, R>,
  ) {
    const frozen = new Set<Freezer>();
    const resuming = yield* Deferred.make<void>();
    const noneFreezing = Latch.makeUnsafe(true);
    /** `engine.freeze` asks until the kernel confirms it, which would undo a resume that began. */
    const freeze = (freezer: Freezer) =>
      Effect.acquireUseRelease(
        noneFreezing.close,
        () =>
          Effect.raceFirst(
            Effect.as(Deferred.await(resuming), false),
            Effect.as(engine.freeze(freezer), true),
          ),
        () => noneFreezing.open,
      ).pipe(Effect.flatMap((done) => (done ? Effect.void : Effect.never)));
    const pause = ({ hold, freezer }: (typeof holds)[number]) =>
      unitLocks.withKey(
        hold.unitId,
        Effect.gen(function* () {
          yield* readDb.read(Holds.recheck(hold));
          const { unitId } = hold;
          const at = yield* Clock.currentTimeMillis;
          const stopsClock = yield* commits.commit(
            Effect.map(ReconcileRows.pauseReadiness(unitId, at), (result) => ({ result })),
          );
          if (stopsClock && slots.taken.has(unitId))
            slots.taken.set(unitId, Number.POSITIVE_INFINITY);
          frozen.add(freezer);
          yield* freeze(freezer);
        }),
      );
    // Neither the unit's lock nor the store is asked: either may be waiting for a full disk.
    const thaw = Effect.suspend(() =>
      Effect.forEach(
        frozen,
        (freezer) =>
          Effect.exit(
            Effect.tap(engine.thaw(freezer), () => Effect.sync(() => frozen.delete(freezer))),
          ),
        { concurrency: "unbounded" },
      ),
    ).pipe(Effect.flatMap(Effect.all), Effect.asVoid);
    const resume = Deferred.succeed(resuming, undefined).pipe(
      Effect.andThen(noneFreezing.await),
      Effect.andThen(thaw),
    );
    // Beside `use`, not after it: ending a call to an engine that hangs takes longer than `atMost`.
    const deadline = Effect.sleep(atMost).pipe(
      Effect.ensuring(Effect.ignore(resume)),
      Effect.andThen(Effect.succeedNone),
    );
    return yield* Effect.forEach(holds, pause, { concurrency: 1, discard: true }).pipe(
      Effect.andThen(Effect.asSome(use)),
      Effect.raceFirst(deadline),
      Effect.onExit(() => resume),
      Effect.ensuring(
        Effect.forEach(holds, ({ hold }) => wake(hold.unitId), { concurrency: 1, discard: true }),
      ),
    );
  });

  /** Pauses the unit for good, as whoever had paused it before the operation left it. */
  const pauseFor = (hold: Holds.OperationUnitHold) =>
    unitLocks.withKey(
      hold.unitId,
      Effect.gen(function* () {
        yield* readDb.read(Holds.recheck(hold));
        const found = yield* containerOf(hold.unitId);
        if (found?.state.running === true && !found.state.paused) {
          yield* engine.pauseContainer(found.id);
        }
      }),
    );

  const unpauseFor = (unitId: Ids.UnitId) =>
    unitLocks
      .withKey(
        unitId,
        Effect.flatMap(containerOf(unitId), (found) =>
          found?.state.paused === true ? engine.unpauseContainer(found.id) : Effect.void,
        ),
      )
      .pipe(Effect.ensuring(wake(unitId)));

  /**
   * Stops a unit over its soft disk limit, leaving it wanted running. Does nothing once the
   * `measured` run has ended or no volume is over the cap it has now.
   */
  const stopForDiskLimit = Effect.fn("UnitReconciler.stopForDiskLimit")(function* (
    unitId: Ids.UnitId,
    runId: Ids.RunId,
    measured: ReadonlyArray<Usage>,
  ) {
    const over = yield* quiesced(unitId, (unit) =>
      Effect.gen(function* () {
        const containerId = yield* runningContainer(unitId);
        const by = { actor: SYSTEM, operationId: null };
        const stopped = yield* authorizer.runSystem(
          "stop",
          "power.stop",
          { unit: unitId },
          Effect.fnUntraced(function* () {
            const runs = yield* ReconcileRows.isOpenRun(runId, containerId);
            const result = runs ? yield* stillOverCap(measured) : [];
            if (result.length === 0) return { result };
            const asked = { reason: DISK_LIMIT_CAUSE, wanted: null, containerId, ...by };
            const prepared = yield* prepareStop(unitId, asked);
            const volumes = namesOf(result);
            const filed = yield* appendHistory({
              ...by,
              unitId,
              verb: "unit.stopped.diskLimit",
              detail: { volumes },
              at: yield* Clock.currentTimeMillis,
            });
            return { result, events: [...prepared.events, filed] };
          }),
        );
        if (stopped.length > 0) yield* settleStop(unit, containerId);
        return stopped;
      }),
    );
    if (over.length === 0) return;
    const volumes = namesOf(over);
    yield* logger.emit("unit.stopped.diskLimit", { unitId, volumes }, "warn");
  });

  const events = yield* FiberHandle.make();
  let watching = false;
  /** Wakes the unit of each engine event until the stream ends. containerd replays none. */
  const follow = (opened: Deferred.Deferred<void>) =>
    engine.events({ type: ["container"], labels: { [Label.kind]: "server" } }).pipe(
      Effect.timeoutOrElse({
        duration: EVENTS_OPEN_TIMEOUT,
        orElse: () => Effect.fail(EngineOffline.make({ operation: "events", cause: "no answer" })),
      }),
      Effect.tap(() => Effect.andThen(Deferred.succeed(opened, undefined), wakeAll)),
      Effect.flatMap(
        Loops.each(
          Effect.fnUntraced(function* (event) {
            const named = event.attributes[Label.unit] ?? null;
            if (event.action === "oom") yield* logger.emit("unit.oom", { unitId: named }, "warn");
            const wakes = WAKES.has(event.action) || event.action.startsWith(HEALTH_STATUS);
            if (wakes && isUnitId(named)) yield* wake(named);
          }),
        ),
      ),
      Effect.scoped,
      Effect.match({ onSuccess: () => "closed", onFailure: (error) => error._tag }),
      Effect.flatMap((reason) =>
        Effect.sync(() => {
          watching = false;
          gathered = false;
        }).pipe(
          Effect.andThen(logger.emit("unit.events.ended", { reason }, "warn")),
          Effect.andThen(PubSub.publish(eventsEnded, undefined)),
        ),
      ),
    );

  /** Follows the engine's events, unless it does. Returns once the stream opened or failed to. */
  const watchEngine = Effect.gen(function* () {
    if (watching) return;
    watching = true;
    const opened = yield* Deferred.make<void>();
    const fiber = yield* Background.runOnly(events)(follow(opened));
    yield* Effect.raceFirst(Deferred.await(opened), Effect.asVoid(Fiber.await(fiber)));
  });

  /** Reads the servers, watches the engine unless it does, and wakes every server. */
  const boot = Effect.gen(function* () {
    if (owed === null) {
      const forgotten = Effect.as(ReconcileRows.unconfirmRunning, { result: undefined });
      yield* commits
        .commit(forgotten)
        .pipe(
          Effect.catch((error) =>
            logger.emit("unit.boot.unconfirmFailed", { reason: error._tag }, "warn"),
          ),
        );
    }
    yield* refreshAll;
    const current = Array.from((yield* SubscriptionRef.get(views)).values());
    owed ??= new Set(
      Arr.map(
        Arr.filter(current, (unit) => unit.wanted === "running"),
        (unit) => unit.unitId,
      ),
    );
    yield* watchEngine;
    yield* wakeAll;
  });

  const reconcile = (unitId: Ids.UnitId) => Effect.andThen(runPass(unitId), wake(unitId));

  return {
    boot,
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
    stopForDiskLimit,
    /** The unit's project network, made on first use. */
    ensureNetwork: starter.ensureNetwork,
    /** The unit was deleted. */
    retired: (unitId: Ids.UnitId) => Effect.andThen(FiberMap.remove(loops, unitId), forget(unitId)),
    view: (unitId: Ids.UnitId) =>
      Effect.map(SubscriptionRef.get(views), (current) =>
        Option.fromNullishOr(current.get(unitId)),
      ),
    views: SubscriptionRef.get(views),
    /** The current views, then every change to them. */
    changes: SubscriptionRef.changes(views),
    /** Runs a pass now and returns once it has run. */
    reconcile,
    wake,
    /** The node's limit on automatic starts changed: the waiting ones look again. */
    dispatch: wakeWaiting,
    /** Whether a server this boot found wanted running has yet to be started and ready. */
    startsPending: Effect.sync(() => owed === null || owed.size > 0),
    /** Tells each time the stream of engine events ends. */
    eventsEnded: PubSub.subscribe(eventsEnded),
  };
});

export class UnitReconciler extends Context.Service<
  UnitReconciler,
  Effect.Success<ReturnType<typeof make>>
>()("alloco/units/UnitReconciler") {}

export const layer = (options?: Options) => Layer.effect(UnitReconciler, make(options));
