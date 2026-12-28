import { Events, Ids } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import {
  ContainerId,
  type ContainerInspect,
  type ContainerSummary,
  type EngineEvent,
} from "@alloco/runtime/engine/EngineTypes.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { inspectUnitContainer, straysOf } from "@alloco/runtime/engine/UnitContainer.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as AppliedContainers from "#catalog/AppliedContainers.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import type { Tx } from "#store/WriteSql.ts";

import * as EngineTime from "../EngineTime.ts";
import * as GracefulStop from "../GracefulStop.ts";
import * as Decisions from "./Decisions.ts";
import * as ReconcileRows from "./ReconcileRows.ts";
import * as StartQueue from "./StartQueue.ts";
import * as Supervision from "./Supervision.ts";
import { type Activity, type UnitView, viewOf } from "./UnitViews.ts";

export type LockedUnit<S> = Lease.Locked<typeof LockOrder.Locks.unit, Ids.UnitId, S>;

export const SYSTEM = "system";

const STORE_REFUSING = "Can't save changes: storage is refusing writes.";
const INSPECT_TIMEOUT = Duration.seconds(5);
const EVENTS_OPEN_TIMEOUT = Duration.seconds(5);
const HEALTH_STATUS = "health_status: ";
const isUnitId = Schema.is(Ids.UnitId);

/** Container events that may change what is running. Each wakes a pass. */
const WAKES: ReadonlySet<string> = new Set([
  "create",
  "start",
  "die",
  "pause",
  "unpause",
  "destroy",
]);

export const now = Clock.clockWith((clock) =>
  Effect.sync((): Decisions.Now => ({
    wall: clock.currentTimeMillisUnsafe(),
    mono: Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n),
  })),
);

/** In monotonic milliseconds; `until` is `null` while the container is still paused. */
interface Pause {
  readonly since: number;
  readonly until: number | null;
}

/**
 * Containers with a unit's labels but not its name, from the latest list. alloco never treats
 * them as the unit's and never stops or removes them; it only reports them.
 */
interface Strays {
  /** When the engine last listed them; `null` before the first list. */
  readonly observedAt: number | null;
  readonly containers: ReadonlyArray<ContainerSummary>;
}

const seenOf = (found: ContainerInspect): Decisions.ObservedContainer => ({
  containerId: found.id,
  running: found.state.running,
  paused: found.state.paused,
  startedAt: EngineTime.nanos(found.state.startedAt),
  finishedAt: found.state.running ? null : EngineTime.nanos(found.state.finishedAt),
  exitCode: found.state.running ? null : found.state.exitCode,
  oomKilled: found.state.oomKilled,
  rebooted: found.state.rebooted,
  health: found.state.health,
});

export const makeReconcilerContext = Effect.fnUntraced(function* (
  wake: (unitId: Ids.UnitId) => Effect.Effect<void>,
) {
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const engine = yield* Engine;
  const managed = yield* ManagedFiles;
  const graceful = yield* GracefulStop.make;

  const activity = yield* PubSub.unbounded<Activity>();
  const views = yield* SubscriptionRef.make<ReadonlyMap<Ids.UnitId, UnitView>>(new Map());
  const memories = new Map<Ids.UnitId, Supervision.Memory>();
  const starting = new Set<Ids.UnitId>();
  const refusing = new Map<Ids.UnitId, string>();
  const failures = new Map<Ids.UnitId, number>();
  const pauses = new Map<Ids.UnitId, Pause>();
  const startedBy = new Map<Ids.UnitId, string>();
  const admittedRuns = new Map<Ids.UnitId, Ids.RunId>();
  const unseen = new Map<Ids.UnitId, Array<Activity>>();
  const wakes = new Map<Ids.UnitId, Queue.Queue<void>>();
  const timers = new Map<Ids.UnitId, number>();
  const unitLocks = Lease.keyed(LockOrder.Locks.unit);

  const queue = yield* StartQueue.make({
    memories,
    wake,
    mono: Effect.map(now, (clock) => clock.mono),
  });

  const owed: { units: Set<Ids.UnitId> | null } = { units: null };

  const tell = (entry: Activity) => Effect.asVoid(PubSub.publish(activity, entry));
  const memoryOf = (unitId: Ids.UnitId) => memories.get(unitId) ?? Supervision.EMPTY;

  const startOf: ReconcileRows.StartOf = (unitId) => ({
    readyBy: memoryOf(unitId).slot.readyBy,
    pausedSince: pauses.get(unitId)?.since ?? null,
  });

  const putView = (unitId: Ids.UnitId, row: ReconcileRows.ViewRow | undefined) =>
    SubscriptionRef.update(views, (current) => {
      const next = new Map(current);
      if (row === undefined) next.delete(unitId);
      else next.set(unitId, viewOf(row, starting.has(unitId), refusing.get(unitId)));
      return next;
    });

  const refreshView = (unitId: Ids.UnitId) =>
    readDb.read(ReconcileRows.viewRows(unitId)).pipe(
      Effect.flatMap((rows) => putView(unitId, rows[0])),
      Effect.ignore,
    );

  const refreshAll = Effect.flatMap(readDb.read(ReconcileRows.viewRows()), (rows) =>
    SubscriptionRef.set(
      views,
      new Map(
        Arr.map(rows, (row) => [row.id, viewOf(row, starting.has(row.id), refusing.get(row.id))]),
      ),
    ),
  );

  const addUnseen = Effect.flatMap(readDb.read(ReconcileRows.viewRows()), (rows) =>
    SubscriptionRef.update(views, (known) => {
      const fresh = Arr.filter(rows, (row) => !known.has(row.id));
      if (fresh.length === 0) return known;
      const added = new Map(known);
      for (const row of fresh) {
        added.set(row.id, viewOf(row, starting.has(row.id), refusing.get(row.id)));
      }
      return added;
    }),
  );

  const wakeQueue = Effect.fnUntraced(function* (unitId: Ids.UnitId) {
    const existing = wakes.get(unitId);
    if (existing !== undefined) return existing;
    const made = yield* Queue.sliding<void>(1);
    const raced = wakes.get(unitId);
    if (raced !== undefined) return raced;
    wakes.set(unitId, made);
    return made;
  });

  const arm = (unitId: Ids.UnitId, at: number | null) =>
    Effect.sync(() => {
      if (at === null) timers.delete(unitId);
      else timers.set(unitId, at);
    });

  const takeUnseen = (unitId: Ids.UnitId) => {
    const read = unseen.get(unitId) ?? [];
    unseen.delete(unitId);
    let told = false;
    return Effect.suspend(() => {
      if (told) return Effect.void;
      told = true;
      return Effect.forEach(read, tell, { concurrency: 1, discard: true });
    });
  };

  const forget = (unitId: Ids.UnitId) =>
    Effect.andThen(
      Effect.sync(() => {
        memories.delete(unitId);
        timers.delete(unitId);
        starting.delete(unitId);
        refusing.delete(unitId);
        failures.delete(unitId);
        pauses.delete(unitId);
        startedBy.delete(unitId);
        admittedRuns.delete(unitId);
        wakes.delete(unitId);
        owed.units?.delete(unitId);
      }),
      Effect.andThen(putView(unitId, undefined), queue.passed(unitId)),
    );

  const recordFor = <E>(
    unitId: Ids.UnitId,
    body: Effect.Effect<ReadonlyArray<Events.EventDraft>, E, Tx>,
  ) =>
    commits
      .commit(
        Effect.map(body, (events) => ({
          result: undefined,
          events,
          hotUpdates: [
            Effect.sync(() => {
              refusing.delete(unitId);
            }),
          ],
        })),
      )
      .pipe(
        Effect.tapError(() => Effect.sync(() => refusing.set(unitId, STORE_REFUSING))),
        Effect.ensuring(refreshView(unitId)),
      );

  const wakeWaiting = Effect.flatMap(SubscriptionRef.get(views), (current) =>
    Effect.forEach(
      Arr.filter(Array.from(current.values()), (unit) => unit.state === "waiting"),
      (unit) => wake(unit.unitId),
      { concurrency: 1, discard: true },
    ),
  );

  const unitContainer = (unitId: Ids.UnitId) =>
    Effect.flatMap(readDb.read(AppliedContainers.of(unitId)), (recorded) =>
      inspectUnitContainer(engine, unitId, recorded),
    );

  const inspect = (unitId: Ids.UnitId) =>
    unitContainer(unitId).pipe(
      Effect.timeoutOrElse({
        duration: INSPECT_TIMEOUT,
        orElse: () =>
          Effect.fail(EngineOffline.make({ operation: "inspect container", cause: "timed out" })),
      }),
      Effect.map((found) =>
        Option.getOrNull(
          Option.map(found, (container) => ({
            ...seenOf(container),
            staleManagedBind: container.mounts.some(
              (mount) => mount.type === "bind" && !managed.ownsSource(unitId, mount.source),
            ),
          })),
        ),
      ),
    );

  const stopContainer = Effect.fn("UnitReconciler.stopContainer")(function* <S>(
    unit: LockedUnit<S>,
    containerId: string,
  ) {
    const unitId = yield* unit.value;
    const id = ContainerId.make(containerId);
    yield* graceful.stop(unitId, id);
    const after = yield* engine
      .inspectContainer(id)
      .pipe(Effect.asSome, Effect.catchTags({ EngineNotFound: () => Effect.succeedNone }));
    if (Option.exists(after, (container) => container.state.running)) {
      yield* engine.killContainer(id).pipe(Effect.catchTags({ EngineConflict: () => Effect.void }));
    }
  });

  const runningContainer = (unitId: Ids.UnitId) =>
    Effect.map(inspect(unitId), (seen) =>
      seen !== null && seen.running ? seen.containerId : null,
    );

  return {
    wake,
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
    stopContainer,
    inspect,
    runningContainer,
    unitContainer,
  };
});

export type ReconcilerContext = Effect.Success<ReturnType<typeof makeReconcilerContext>>;

export const makeReconcilerRuntime = Effect.fnUntraced(function* (
  ctx: ReconcilerContext,
  passes: {
    readonly runPass: (unitId: Ids.UnitId, woken?: boolean) => Effect.Effect<boolean>;
    readonly tryPass: (unitId: Ids.UnitId) => Effect.Effect<boolean>;
  },
) {
  const commits = yield* CommitCoordinator;
  const logger = yield* Logger;
  const readDb = yield* ReadDb;
  const engine = yield* Engine;

  const loops = yield* FiberMap.make<Ids.UnitId>();
  const consumer = yield* FiberHandle.make();
  const consumerEnded = yield* Ref.make(false);
  const booted = yield* Ref.make(false);
  const strays = yield* Ref.make<Strays>({ observedAt: null, containers: [] });

  const loop = Effect.fnUntraced(function* (unitId: Ids.UnitId) {
    const queue = yield* ctx.wakeQueue(unitId);
    while (true) {
      const due = ctx.timers.get(unitId);
      const { mono } = yield* now;
      if (due === undefined) yield* Queue.take(queue);
      else if (due > mono) {
        yield* Effect.raceFirst(Queue.take(queue), Effect.sleep(Duration.millis(due - mono)));
      }
      const ran = yield* passes.runPass(unitId, true).pipe(Effect.withTracerEnabled(false));
      if (!ran) return;
    }
  });

  const ensureLoop = (unitId: Ids.UnitId) =>
    Effect.asVoid(
      Background.run(loops, unitId, { onlyIfMissing: true, startImmediately: false })(loop(unitId)),
    );

  const wake = (unitId: Ids.UnitId): Effect.Effect<void> =>
    Effect.andThen(
      Effect.flatMap(ctx.wakeQueue(unitId), (queue) => Queue.offer(queue, undefined)),
      ensureLoop(unitId),
    );

  const quiesced = <A, E>(
    unitId: Ids.UnitId,
    effect: Lease.Use<typeof LockOrder.Locks.unit, Ids.UnitId, A, E>,
  ) =>
    Effect.andThen(FiberMap.remove(loops, unitId), ctx.unitLocks.withKey(unitId, effect)).pipe(
      Effect.ensuring(wake(unitId)),
    );

  const handle = Effect.fn("UnitReconciler.handle", { root: true })(function* (event: EngineEvent) {
    const told: Activity = {
      _tag: "observed",
      action: event.action,
      containerId: event.id,
      timeNano: event.timeNano,
    };
    const named = event.attributes[Label.unit];
    if (event.action === "oom") yield* logger.emit("unit.oom", { unitId: named ?? null }, "warn");
    const wakes = WAKES.has(event.action) || Str.startsWith(HEALTH_STATUS)(event.action);
    if (named === undefined || !isUnitId(named) || !wakes) return yield* ctx.tell(told);
    ctx.unseen.set(named, [...(ctx.unseen.get(named) ?? []), told]);
    yield* wake(named);
  });

  const ended = (reason: string) =>
    Ref.set(consumerEnded, true).pipe(
      Effect.andThen(logger.emit("unit.events.ended", { reason }, "warn")),
      Effect.andThen(ctx.tell({ _tag: "eventsEnded", reason })),
    );

  const consume = Effect.fn("UnitReconciler.consume")(
    function* (opened: Deferred.Deferred<void>) {
      const events = yield* engine
        .events({ type: ["container"], labels: { [Label.kind]: "server" } })
        .pipe(
          Effect.timeoutOrElse({
            duration: EVENTS_OPEN_TIMEOUT,
            orElse: () =>
              Effect.fail(EngineOffline.make({ operation: "events", cause: "no answer" })),
          }),
        );
      yield* Deferred.succeed(opened, undefined);
      const current = yield* SubscriptionRef.get(ctx.views);
      yield* ctx.queue.gather(current.keys());
      yield* Effect.forEach(current.keys(), wake, { concurrency: 1, discard: true });
      yield* events.pipe(Loops.each(handle));
    },
    Effect.scoped,
    Effect.matchEffect({
      onSuccess: () => ended("closed"),
      onFailure: (error) => ended(error._tag),
    }),
  );

  const watchEngine = Effect.gen(function* () {
    const dying = yield* Ref.getAndSet(consumerEnded, false);
    const opened = yield* Deferred.make<void>();
    const fiber = yield* Background.runOnly(consumer, { onlyIfMissing: !dying })(consume(opened));
    yield* opened.pipe(
      Deferred.await,
      Effect.raceFirst(fiber.pipe(Fiber.await, Effect.asVoid)),
      Effect.timeoutOption(EVENTS_OPEN_TIMEOUT),
    );
  });

  const wakeAll = Effect.fnUntraced(function* (gathered: boolean) {
    const first = !(yield* Ref.getAndSet(booted, true));
    if (first) {
      yield* commits
        .commit(Effect.as(ReconcileRows.unconfirmRunning, { result: undefined }))
        .pipe(
          Effect.catch((error) =>
            logger.emit("unit.boot.unconfirmFailed", { reason: error._tag }, "warn"),
          ),
        );
      yield* ctx.refreshAll.pipe(Effect.tapError(() => Ref.set(booted, false)));
      const read = yield* SubscriptionRef.get(ctx.views);
      ctx.owed.units = new Set(
        Arr.map(
          Arr.filter(Array.from(read.values()), (unit) => unit.wanted === "running"),
          (unit) => unit.unitId,
        ),
      );
    } else {
      yield* ctx.addUnseen.pipe(Effect.ignore);
    }
    yield* watchEngine;
    const current = yield* SubscriptionRef.get(ctx.views);
    if (first || gathered) yield* ctx.queue.gather(current.keys());
    yield* Effect.forEach(current.keys(), wake, { concurrency: 1, discard: true });
  });

  const noteStrays = Effect.fn("UnitReconciler.noteStrays")(function* (
    listed: ReadonlyArray<ContainerSummary>,
  ) {
    const recorded = yield* readDb.read(AppliedContainers.all);
    const found = straysOf(engine.installation, listed, recorded);
    const before = yield* Ref.get(strays);
    const at = yield* Clock.currentTimeMillis;
    yield* Ref.set(strays, { observedAt: at, containers: found });
    const known = new Set(Arr.map(before.containers, (container) => container.id));
    yield* Effect.forEach(
      Arr.filter(found, (container) => !known.has(container.id)),
      (container) =>
        logger.emit(
          "unit.container.stray",
          {
            unitId: container.labels[Label.unit] ?? null,
            containerId: container.id,
            name: container.name,
            state: container.state,
          },
          "warn",
        ),
      { concurrency: 1, discard: true },
    );
  });

  const listServers = engine.listContainers({ [Label.kind]: "server" }).pipe(
    Effect.tap(noteStrays),
    Effect.catch((error) =>
      Effect.as(logger.emit("unit.reconcile.listFailed", { reason: error._tag }, "warn"), null),
    ),
  );

  const reconcileAll = Effect.gen(function* () {
    yield* ctx.refreshAll.pipe(Effect.ignore);
    yield* listServers;
    const current = yield* SubscriptionRef.get(ctx.views);
    yield* Effect.forEach(
      current.keys(),
      (unitId) => Effect.andThen(passes.tryPass(unitId), ensureLoop(unitId)),
      { concurrency: 1, discard: true },
    );
  });

  const sweep = Effect.gen(function* () {
    const known = new Set((yield* SubscriptionRef.get(ctx.views)).keys());
    yield* ctx.refreshAll.pipe(Effect.ignore);
    yield* listServers;
    const current = yield* SubscriptionRef.get(ctx.views);
    yield* Effect.forEach(
      Arr.filter(Array.from(current.keys()), (unitId) => !known.has(unitId)),
      wake,
      { concurrency: 1, discard: true },
    );
  });

  return {
    loops,
    ensureLoop,
    wake,
    quiesced,
    boot: wakeAll(false),
    engineBack: wakeAll(true),
    startsPending: Effect.sync(() => ctx.owed.units === null || ctx.owed.units.size > 0),
    reconcileAll,
    sweep,
    strays: Ref.get(strays),
  };
});

export type ReconcilerRuntime = Effect.Success<ReturnType<typeof makeReconcilerRuntime>>;
