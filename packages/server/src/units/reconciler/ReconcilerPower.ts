import { Events, Ids } from "@alloco/contract";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { Freezer } from "@alloco/runtime/engine/EngineTypes.ts";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { Authorizer } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { edges } from "#catalog/UnitRows.ts";
import * as Alerts from "#ops/Alerts.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import * as Holds from "#ops/Holds.ts";
import * as Locks from "#ops/Locks.ts";
import { OperationBusy } from "#ops/OperationErrors.ts";
import { requireComplete } from "#storage/VolumeRows.ts";
import { stillOverCap, type Usage } from "#storage/Volumes.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict } from "#store/StoreErrors.ts";

import * as StartOrder from "../StartOrder.ts";
import type { StartOutcome } from "../UnitReconciler.ts";
import { DISK_LIMIT_CAUSE, NOT_ENOUGH_BUDGET } from "./Causes.ts";
import {
  now,
  SYSTEM,
  type LockedUnit,
  type ReconcilerContext,
  type ReconcilerRuntime,
} from "./ReconcilerContext.ts";
import * as ReconcileRows from "./ReconcileRows.ts";
import {
  BudgetAdmission,
  causeOf,
  type ReconcilerPasses,
  type StartFailure,
} from "./ReconcilerPasses.ts";
import * as Supervision from "./Supervision.ts";

const StateRow = Schema.Struct({ observed_state: Schema.NullOr(Events.UnitState) });

const describeOverCap = (volume: Usage) => {
  const inodesCap = inodeCapOf(volume.capBytes);
  const bytesOver = volume.bytesUsed > volume.capBytes;
  const inodesOver = volume.inodesUsed > inodesCap;
  if (bytesOver && inodesOver) {
    return `${volume.name}: ${volume.bytesUsed} of ${volume.capBytes} bytes and ${volume.inodesUsed} of ${inodesCap} entries`;
  }
  if (inodesOver) return `${volume.name}: ${volume.inodesUsed} of ${inodesCap} entries`;
  return `${volume.name}: ${volume.bytesUsed} of ${volume.capBytes} bytes`;
};

const actorOf = (proof: { readonly actor: PrincipalLoader.Actor }) =>
  PrincipalLoader.actorKey(proof.actor);

export const makeReconcilerPower = Effect.fnUntraced(function* (
  ctx: ReconcilerContext,
  passes: ReconcilerPasses,
  runtime: ReconcilerRuntime,
) {
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const engine = yield* Engine;
  const logger = yield* Logger;
  const commits = yield* CommitCoordinator;

  const runningRun = (unitId: Ids.UnitId) =>
    Effect.map(SubscriptionRef.get(ctx.views), (current) => {
      const view = current.get(unitId);
      return view?.state === "running" ? (view.run?.runId ?? null) : null;
    });

  const admit = Effect.fn("UnitReconciler.admit")(function* (
    unitId: Ids.UnitId,
    by: { readonly actor: string; readonly operationId: Ids.OperationId | null },
  ) {
    const found = yield* ReconcileRows.readUnit(unitId);
    if (Option.isNone(found)) {
      return yield* Conflict.make({
        code: "unit_not_startable",
        detail: "The server no longer exists.",
      });
    }
    const unit = found.value;
    if (yield* ReconcileRows.lockedByOther(unitId, by.operationId)) {
      return yield* OperationBusy.make({ locks: [Locks.unitLock(unitId)] });
    }
    if (unit.facts.desiredSpecId === null) {
      return yield* Conflict.make({
        code: "unit_not_startable",
        detail: "This server has no saved configuration to run.",
      });
    }
    yield* requireComplete({ unit: unitId });
    const at = yield* Clock.currentTimeMillis;
    yield* ReconcileRows.setWanted(unitId, "running", at);
    yield* BudgetUsage.admitUnit(unitId, unit.limits);
    const current = yield* ReadSql.use(
      (sql) => sql`SELECT observed_state FROM unit WHERE id = ${unitId}`,
    ).pipe(Rows.one(StateRow));
    const state =
      current.observed_state === "running"
        ? []
        : yield* ReconcileRows.changeState({ unitId, state: "starting", cause: null, at });
    const reserved = ctx.admittedRuns.get(unitId);
    const pendingRunId =
      current.observed_state === "running"
        ? null
        : reserved !== undefined
          ? reserved
          : yield* Ids.make("run");
    const history = yield* ReconcileRows.appendHistory({
      unitId,
      actor: by.actor,
      verb: "unit.start",
      detail: {},
      at,
      operationId: by.operationId,
    });
    return {
      result: pendingRunId,
      events: [...state, history],
      hotUpdates: [
        Effect.sync(() => {
          ctx.memories.set(unitId, Supervision.admitted(ctx.memoryOf(unitId)));
          ctx.startedBy.set(unitId, by.actor);
          if (pendingRunId !== null) ctx.admittedRuns.set(unitId, pendingRunId);
          else ctx.admittedRuns.delete(unitId);
        }),
      ],
    };
  });

  const prepareStop = Effect.fn("UnitReconciler.prepareStop")(function* (
    unitId: Ids.UnitId,
    stop: {
      readonly reason: string;
      readonly wanted: "running" | "stopped" | null;
      readonly actor: string;
      readonly operationId: Ids.OperationId | null;
      readonly containerId: string | null;
    },
  ) {
    const found = yield* ReconcileRows.readUnit(unitId);
    if (Option.isNone(found)) {
      return yield* Conflict.make({
        code: "unit_not_startable",
        detail: "The server no longer exists.",
      });
    }
    if (yield* ReconcileRows.lockedByOther(unitId, stop.operationId)) {
      return yield* OperationBusy.make({ locks: [Locks.unitLock(unitId)] });
    }
    if (stop.wanted === "running") yield* requireComplete({ unit: unitId });
    if (stop.containerId === null && (yield* ReconcileRows.stoppedAs(unitId, stop.wanted))) {
      return { result: undefined, events: [] };
    }
    const at = yield* Clock.currentTimeMillis;
    if (stop.containerId !== null) {
      yield* ReconcileRows.recordStopIntent(unitId, {
        containerId: stop.containerId,
        reason: stop.reason,
        at,
      });
    }
    if (stop.wanted !== null) yield* ReconcileRows.setWanted(unitId, stop.wanted, at);
    const state = yield* ReconcileRows.changeState({
      unitId,
      state: stop.containerId === null ? "stopped" : "stopping",
      cause: stop.reason,
      at,
    });
    const history = yield* ReconcileRows.appendHistory({
      unitId,
      actor: stop.actor,
      verb: "unit.stop",
      detail: { reason: stop.reason },
      at,
      operationId: stop.operationId,
    });
    const settled = stop.wanted === null ? [] : yield* Alerts.settleWaits(at);
    return {
      result: undefined,
      events: [...state, ...settled, history],
      hotUpdates: [
        Effect.sync(() => {
          ctx.admittedRuns.delete(unitId);
        }),
      ],
    };
  });

  const settleStop = Effect.fn("UnitReconciler.settleStop")(function* <S>(
    unit: LockedUnit<S>,
    containerId: string | null,
  ) {
    const unitId = yield* unit.value;
    yield* ctx.refreshView(unitId);
    if (containerId !== null) yield* ctx.stopContainer(unit, containerId);
    const plan = yield* passes.pass(unit);
    yield* ctx.arm(unitId, plan?.wakeAt ?? null);
    yield* ctx.wakeWaiting;
  });

  const startNow = Effect.fn("UnitReconciler.startNow")(function* <S>(
    unit: LockedUnit<S>,
    by: { readonly actor: string; readonly operationId: Ids.OperationId | null },
  ) {
    const unitId = yield* unit.value;
    const admission = yield* authorizer.runSystem("start", "power.start", { unit: unitId }, () =>
      Effect.map(admit(unitId, by), (outcome) => ({
        ...outcome,
        result: new BudgetAdmission(unit),
      })),
    );
    yield* ctx.refreshView(unitId);
    const attempt = Effect.gen(function* () {
      const readAt = yield* now;
      const found = yield* readDb.read(ReconcileRows.read(unitId, ctx.startOf, readAt));
      if (Option.isNone(found)) {
        return yield* Conflict.make({
          code: "unit_not_startable",
          detail: "The server no longer exists.",
        });
      }
      return yield* passes.startAction(unit, found.value, {
        reuse: false,
        admission,
        operationId: by.operationId,
      });
    });
    const launch: Effect.Effect<StartOutcome, StartFailure, S> = Effect.catchTags(attempt, {
      RunEndUnread: () =>
        passes.pass(unit).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              ctx.memories.set(unitId, Supervision.admitted(ctx.memoryOf(unitId)));
            }),
          ),
          Effect.andThen(Effect.suspend(() => launch)),
        ),
    });
    const started = yield* launch;
    if (started._tag === "alreadyRunning") yield* passes.pass(unit);
    return started;
  });

  const start = Effect.fn("UnitReconciler.start")(function* (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
  ) {
    yield* authorizer
      .admits(principal, [{ action: "power.start", targets: { unit: unitId } }])
      .pipe(Effect.catchTags({ Invalid: Effect.die }));
    return yield* runtime.quiesced(unitId, () =>
      Effect.gen(function* () {
        yield* passes.starter.preflight(unitId);
        const admitted = yield* authorizer.run(
          principal,
          "power.start",
          { unit: unitId },
          (proof) => admit(proof.targets.unit, { actor: actorOf(proof), operationId: null }),
        );
        yield* ctx.refreshView(unitId);
        return (yield* runningRun(unitId)) ?? admitted;
      }),
    );
  });

  const startAnyway = Effect.fn("UnitReconciler.startAnyway")(function* (
    unitId: Ids.UnitId,
    actor: string,
  ) {
    if (!(yield* ReconcileRows.waiting(unitId))) {
      return yield* Conflict.make({
        code: "unit_not_waiting",
        detail: "This server is not waiting for other servers to start.",
      });
    }
    const history = yield* ReconcileRows.appendHistory({
      unitId,
      actor,
      verb: "unit.start.now",
      detail: {},
      at: yield* Clock.currentTimeMillis,
    });
    return {
      result: undefined,
      events: [history],
      hotUpdates: [
        Effect.sync(() =>
          ctx.memories.set(unitId, { ...ctx.memoryOf(unitId), startAnyway: actor }),
        ),
      ],
    };
  });

  const cancelWait = (principal: PrincipalLoader.Principal, unitId: Ids.UnitId) =>
    Effect.andThen(
      authorizer
        .admits(principal, [{ action: "power.start", targets: { unit: unitId } }])
        .pipe(Effect.catchTags({ Invalid: Effect.die })),
      runtime.quiesced(unitId, () =>
        authorizer.run(principal, "power.start", { unit: unitId }, (proof) =>
          startAnyway(proof.targets.unit, actorOf(proof)),
        ),
      ),
    );

  const stop = (principal: PrincipalLoader.Principal, unitId: Ids.UnitId) =>
    runtime.quiesced(unitId, (unit) =>
      Effect.gen(function* () {
        const containerId = yield* ctx.runningContainer(unitId);
        yield* authorizer.run(principal, "power.stop", { unit: unitId }, (proof) =>
          prepareStop(proof.targets.unit, {
            reason: "Stopped.",
            wanted: "stopped",
            actor: actorOf(proof),
            operationId: null,
            containerId,
          }),
        );
        yield* settleStop(unit, containerId);
      }),
    );

  const restart = (principal: PrincipalLoader.Principal, unitId: Ids.UnitId) =>
    runtime.quiesced(unitId, (unit) =>
      Effect.gen(function* () {
        const containerId = yield* ctx.runningContainer(unitId);
        const actor = yield* authorizer.run(principal, "power.restart", { unit: unitId }, (proof) =>
          Effect.map(
            prepareStop(proof.targets.unit, {
              reason: "Restarting.",
              wanted: "running",
              actor: actorOf(proof),
              operationId: null,
              containerId,
            }),
            (mutation) => ({ ...mutation, result: actorOf(proof) }),
          ),
        );
        yield* settleStop(unit, containerId);
        const started = yield* startNow(unit, { actor, operationId: null });
        return started._tag === "started" ? started.runId : yield* runningRun(unitId);
      }),
    );

  const startFor = (unitId: Ids.UnitId, by: { readonly operationId: Ids.OperationId | null }) =>
    runtime.quiesced(unitId, (unit) =>
      startNow(unit, { actor: SYSTEM, operationId: by.operationId }),
    );

  const containerNow = (unitId: Ids.UnitId) =>
    ctx.unitContainer(unitId).pipe(Effect.map(Option.getOrNull));

  const extendReadiness = Effect.fnUntraced(function* (unitId: Ids.UnitId) {
    const pausedMs = yield* ctx.unitLocks.withKey(unitId, () =>
      Effect.sync(() => {
        const pause = ctx.pauses.get(unitId);
        if (pause === undefined || pause.until === null) return 0;
        const lost = pause.until - pause.since;
        ctx.memories.set(unitId, Supervision.extended(ctx.memoryOf(unitId), lost));
        ctx.pauses.delete(unitId);
        return lost;
      }),
    );
    if (pausedMs === 0) return;
    yield* ctx
      .recordFor(unitId, ReconcileRows.extendReadiness(unitId, pausedMs))
      .pipe(Effect.ignore);
    yield* runtime.wake(unitId);
    yield* ctx.wakeWaiting;
  });

  const resumed = (unitId: Ids.UnitId) =>
    Effect.map(now, ({ mono }) => {
      const pause = ctx.pauses.get(unitId);
      if (pause?.until === null) ctx.pauses.set(unitId, { ...pause, until: mono });
    });

  const whilePaused = Effect.fn("UnitReconciler.whilePaused")(function* <A, E>(
    holds: ReadonlyArray<{ readonly hold: Holds.OperationUnitHold; readonly freezer: Freezer }>,
    atMost: Duration.Input,
    use: Effect.Effect<A, E>,
  ) {
    const taken = new Map<Ids.UnitId, Freezer>();
    const resuming = yield* Deferred.make<void>();
    const noneFreezing = Latch.makeUnsafe(true);
    const freeze = (freezer: Freezer) =>
      Effect.acquireUseRelease(
        noneFreezing.close,
        () =>
          Effect.raceFirst(
            Effect.as(Deferred.await(resuming), false),
            Effect.as(engine.freeze(freezer), true),
          ),
        () => noneFreezing.open,
      ).pipe(Effect.flatMap((frozen) => (frozen ? Effect.void : Effect.never)));
    const pause = ({ hold, freezer }: (typeof holds)[number]) =>
      ctx.unitLocks.withKey(hold.unitId, () =>
        Effect.gen(function* () {
          yield* readDb.read(Holds.recheck(hold));
          const { mono } = yield* now;
          taken.set(hold.unitId, freezer);
          ctx.pauses.set(hold.unitId, { since: mono, until: null });
          yield* freeze(freezer);
        }),
      );
    const thaw = Effect.suspend(() =>
      Effect.forEach(
        Arr.filter(Array.from(taken), ([unitId]) => ctx.pauses.get(unitId)?.until === null),
        ([unitId, freezer]) => Effect.exit(Effect.andThen(engine.thaw(freezer), resumed(unitId))),
        { concurrency: "unbounded" },
      ),
    ).pipe(Effect.flatMap(Effect.all), Effect.asVoid);
    const resume = Deferred.succeed(resuming, undefined).pipe(
      Effect.andThen(noneFreezing.await),
      Effect.andThen(thaw),
    );
    const deadline = Effect.sleep(atMost).pipe(
      Effect.ensuring(Effect.ignore(resume)),
      Effect.andThen(Effect.succeedNone),
    );
    const ended = yield* Effect.forEach(holds, pause, { concurrency: 1, discard: true }).pipe(
      Effect.andThen(Effect.asSome(use)),
      Effect.raceFirst(deadline),
      Effect.onExit(() => resume),
      Effect.exit,
    );
    yield* Effect.forEach(taken.keys(), extendReadiness, { concurrency: 1, discard: true });
    return yield* ended;
  });

  const pauseFor = (hold: Holds.OperationUnitHold) =>
    ctx.unitLocks.withKey(hold.unitId, () =>
      Effect.gen(function* () {
        yield* readDb.read(Holds.recheck(hold));
        const found = yield* containerNow(hold.unitId);
        if (found !== null && found.state.running && !found.state.paused) {
          yield* engine.pauseContainer(found.id);
        }
      }),
    );

  const unpauseFor = (unitId: Ids.UnitId) =>
    ctx.unitLocks
      .withKey(unitId, () =>
        Effect.gen(function* () {
          const found = yield* containerNow(unitId);
          if (found !== null && found.state.paused) yield* engine.unpauseContainer(found.id);
          yield* resumed(unitId);
        }),
      )
      .pipe(Effect.andThen(extendReadiness(unitId)));

  const notEnoughBudget = Effect.fn("UnitReconciler.notEnoughBudget")(function* (
    unitId: Ids.UnitId,
  ) {
    const clock = yield* now;
    ctx.memories.set(unitId, Supervision.startFailed(ctx.memoryOf(unitId), clock.mono));
    yield* ctx
      .recordFor(
        unitId,
        Effect.gen(function* () {
          yield* ReconcileRows.setWanted(unitId, "running", clock.wall);
          return yield* ReconcileRows.changeState({
            unitId,
            state: "stopped",
            cause: NOT_ENOUGH_BUDGET,
            at: clock.wall,
          });
        }),
      )
      .pipe(Effect.ignore);
    yield* runtime.wake(unitId);
    return NOT_ENOUGH_BUDGET;
  });

  const startAllFor = Effect.fn("UnitReconciler.startAllFor")(function* (
    unitIds: ReadonlyArray<Ids.UnitId>,
    by: { readonly operationId: Ids.OperationId | null },
  ) {
    const all = yield* readDb.read(edges);
    const outcomes = new Map<Ids.UnitId, string | null>();
    for (const round of StartOrder.startRounds(unitIds, all)) {
      const results = yield* Effect.forEach(
        round,
        (unitId) =>
          startFor(unitId, by).pipe(
            Effect.as<string | null>(null),
            Effect.catchTags({ BudgetExceeded: () => notEnoughBudget(unitId) }),
            Effect.catch((error) => error.pipe(causeOf, Effect.succeed)),
          ),
        { concurrency: "unbounded" },
      );
      Arr.forEach(round, (unitId, index) => outcomes.set(unitId, results[index] ?? null));
    }
    return outcomes;
  });

  const stopFor = (
    hold: Holds.OperationUnitHold,
    options: { readonly reason: string; readonly wanted?: "running" | "stopped" },
  ) =>
    runtime.quiesced(hold.unitId, (unit) =>
      Effect.gen(function* () {
        const containerId = yield* ctx.runningContainer(hold.unitId);
        yield* authorizer.runSystem("stop", "power.stop", { unit: hold.unitId }, () =>
          Effect.andThen(
            Holds.recheck(hold),
            prepareStop(hold.unitId, {
              reason: options.reason,
              wanted: options.wanted ?? null,
              actor: SYSTEM,
              operationId: hold.operationId,
              containerId,
            }),
          ),
        );
        yield* settleStop(unit, containerId);
      }),
    );

  const restartFor = Effect.fn("UnitReconciler.restartFor")(function* (
    hold: Holds.OperationUnitHold,
  ) {
    yield* readDb.read(requireComplete({ unit: hold.unitId }));
    yield* stopFor(hold, { reason: "Restarting." });
    yield* runtime.quiesced(hold.unitId, (unit) =>
      Effect.andThen(
        readDb.read(Holds.recheck(hold)),
        Effect.asVoid(startNow(unit, { actor: SYSTEM, operationId: hold.operationId })),
      ),
    );
  });

  const stopForDiskLimit = Effect.fn("UnitReconciler.stopForDiskLimit")(function* (
    unitId: Ids.UnitId,
    runId: Ids.RunId,
    measured: ReadonlyArray<Usage>,
  ) {
    const over = yield* runtime.quiesced(unitId, (unit) =>
      Effect.gen(function* () {
        const containerId = yield* ctx.runningContainer(unitId);
        const stopped = yield* authorizer.runSystem(
          "stop",
          "power.stop",
          { unit: unitId },
          Effect.fnUntraced(function* () {
            const runs = yield* ReconcileRows.isOpenRun(runId, containerId);
            const still = runs ? yield* stillOverCap(measured) : [];
            if (still.length === 0) return { result: still };
            const stop = yield* prepareStop(unitId, {
              reason: DISK_LIMIT_CAUSE,
              wanted: null,
              actor: SYSTEM,
              operationId: null,
              containerId,
            });
            return { ...stop, result: still };
          }),
        );
        if (stopped.length > 0) yield* settleStop(unit, containerId);
        return stopped;
      }),
    );
    if (over.length === 0) return;
    const at = yield* Clock.currentTimeMillis;
    const volumes = Arr.join(Arr.map(over, describeOverCap), "; ");
    yield* logger.emit("unit.stopped.diskLimit", { unitId, volumes }, "warn");
    yield* commits.commit(
      Effect.map(
        ReconcileRows.appendHistory({
          unitId,
          actor: SYSTEM,
          verb: "unit.stopped.diskLimit",
          detail: { volumes },
          at,
        }),
        (event) => ({ result: undefined, events: [event] }),
      ),
    );
  });

  return {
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
  };
});
