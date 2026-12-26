import { Ids } from "@alloco/contract";
import { Logger } from "@alloco/core/observability/Logger.ts";
import * as Metrics from "@alloco/core/observability/Metrics.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as BudgetUsage from "#ops/BudgetUsage.ts";
import type { BudgetExceeded } from "#ops/OperationErrors.ts";
import { ReadDb } from "#store/ReadDb.ts";

import { EnginePhase } from "../EnginePhase.ts";
import type { UnitContainers } from "./ContainerInspection.ts";
import * as Decisions from "./Decisions.ts";
import type { ReadinessChecks } from "./ReadinessChecks.ts";
import * as ReconcileRows from "./ReconcileRows.ts";
import { now, type LockedUnit, type ReconcilerState } from "./ReconcilerState.ts";
import type { UnitStarts } from "./StartAdmission.ts";
import * as Supervision from "./Supervision.ts";

/** A pass that failed (engine or store error) retries after 1 s, doubling up to 30 s. */
const RETRY_BASE_MS = 1000;

const RETRY_MAX_MS = 30_000;

const seenFields = (seen: Decisions.ObservedContainer | null) => ({
  containerId: seen?.containerId ?? null,
  running: seen?.running ?? false,
  startedAt: seen?.startedAt?.toString() ?? null,
});

/**
 * Whether this pass makes an automatic start wait from a state that does not count against the
 * budget. A waiting unit does count, so it is admitted when the wait begins.
 */
const entersWait = (read: ReconcileRows.Read, plan: Decisions.Plan, memory: Supervision.Memory) =>
  plan.row !== null &&
  Decisions.awaitsStart(plan) &&
  !memory.admitted &&
  !BudgetUsage.holdsBudget(read.rows.state);

/**
 * The supervision memory after a pass: the plan's memory plus anything the event intake and cgroup
 * samples added while the pass ran (which `decide` did not see).
 */
const merged = (
  seen: Supervision.Memory,
  planned: Supervision.Memory,
  now: Supervision.Memory,
): Supervision.Memory => {
  const kept = new Set(planned.events);
  const dropped = new Set(Arr.filter(seen.events, (event) => !kept.has(event)));
  return {
    ...planned,
    events: Arr.filter(now.events, (event) => !dropped.has(event)),
    oom: now.oom === seen.oom ? planned.oom : now.oom,
    ...slotOf(seen, planned, now),
  };
};

/**
 * The unit's place in the start queue after a pass. The queue changed it meanwhile if it granted
 * the unit a slot, which is then the unit's with the deadline it came with, or took an overdue
 * one back, which the pass must not hand out again.
 */
const slotOf = (
  seen: Supervision.Memory,
  planned: Supervision.Memory,
  now: Supervision.Memory,
): Pick<Supervision.Memory, "slot" | "readyWithinMs" | "readyBy"> => {
  if (planned.slot === "queued" && now.slot === "held") {
    return { slot: "held", readyWithinMs: null, readyBy: now.readyBy };
  }
  const takenBack = seen.slot === "held" && now.slot === "none" && planned.slot === "held";
  return {
    slot: takenBack ? "none" : planned.slot,
    readyWithinMs: planned.readyWithinMs,
    readyBy: planned.readyBy,
  };
};

interface UnitPassesDependencies {
  readonly tell: ReconcilerState["tell"];
  readonly wake: (unitId: Ids.UnitId) => Effect.Effect<void>;
  readonly stopContainer: UnitContainers["stopContainer"];
  readonly startAction: UnitStarts["startAction"];
  readonly probing: ReadinessChecks["probing"];
  readonly takeUnseen: ReconcilerState["takeUnseen"];
  readonly memoryOf: ReconcilerState["memoryOf"];
  readonly startOf: ReconcilerState["startOf"];
  readonly pauses: ReconcilerState["pauses"];
  readonly forget: ReconcilerState["forget"];
  readonly inspect: UnitContainers["inspect"];
  readonly engineNow: ReconcilerState["engineNow"];
  readonly recordFor: ReconcilerState["recordFor"];
  readonly spanOf: UnitStarts["spanOf"];
  readonly startFailed: UnitStarts["startFailed"];
  readonly memories: ReconcilerState["memories"];
  readonly wakeWaiting: ReconcilerState["wakeWaiting"];
  readonly owed: ReconcilerState["owed"];
  readonly unitLocks: ReconcilerState["unitLocks"];
  readonly failures: ReconcilerState["failures"];
  readonly arm: ReconcilerState["arm"];
  readonly queue: ReconcilerState["queue"];
}

export const makeUnitPasses = Effect.fnUntraced(function* ({
  tell,
  wake,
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
}: UnitPassesDependencies) {
  const logger = yield* Logger;
  const engine = yield* Engine;
  const readDb = yield* ReadDb;
  const enginePhase = yield* EnginePhase;

  const trace = (
    unitId: Ids.UnitId,
    read: ReconcileRows.Read,
    plan: Decisions.Plan,
    seen: Decisions.ObservedContainer | null,
  ) =>
    logger.emit("unit.reconcile", {
      unitId,
      ...Decisions.described(plan),
      runCause: plan.close?.cause ?? null,
      exitCode: plan.close?.exitCode ?? null,
      state: plan.state?.state ?? null,
      cause: plan.state?.cause ?? null,
      wanted: plan.wanted,
      configPending: read.rows.configPending,
      ...seenFields(seen),
    });

  const tellPlan = (unitId: Ids.UnitId, plan: Decisions.Plan, mono: number) => {
    const counted = plan.close?.cause === "crash" || plan.close?.cause === "after OOM";
    const due = plan.memory.due;
    return counted && plan.state?.state === "starting" && due !== null
      ? tell({ _tag: "restartScheduled", unitId, delayMs: Math.max(0, due - mono) })
      : Effect.void;
  };

  const act = Effect.fnUntraced(function* <S>(
    unit: LockedUnit<S>,
    read: ReconcileRows.Read,
    plan: Decisions.Plan,
  ) {
    const unitId = yield* unit.value;
    const action = plan.action;
    switch (action._tag) {
      case "none":
        return;
      case "unpause":
        return yield* Effect.andThen(
          engine.unpauseContainer(ContainerId.make(action.containerId)),
          wake(unitId),
        );
      case "stop":
        return yield* stopContainer(unit, action.containerId).pipe(
          Effect.andThen(
            plan.row === "stopIntent"
              ? Effect.void
              : tell({ _tag: "driftStopped", unitId, containerId: action.containerId }),
          ),
          Effect.andThen(wake(unitId)),
        );
      case "start":
        return yield* startAction(unit, read, {
          reuse: action.reuse,
          applies: action.applies,
          operationId: null,
        }).pipe(Effect.ignore, Effect.andThen(wake(unitId)));
      case "probe":
        return yield* probing(unitId, read);
    }
  });

  /**
   * The budget's refusal of this unit, if it does not fit, read inside the pass's transaction so
   * that no other start is admitted in between.
   */
  const overBudget = Effect.fn("UnitReconciler.overBudget")(function* (unitId: Ids.UnitId) {
    const unit = yield* ReconcileRows.readUnit(unitId);
    if (Option.isNone(unit)) return null;
    return yield* BudgetUsage.admitUnit(unitId, unit.value.limits).pipe(
      Effect.as(null),
      Effect.catchTags({ BudgetExceeded: (error) => Effect.succeed(error) }),
    );
  });

  const pass = <S>(unit: LockedUnit<S>, woken = false) =>
    Effect.flatMap(unit.value, (unitId) => {
      const tellSeen = takeUnseen(unitId);
      return passing(unit, tellSeen, woken).pipe(
        Metrics.timed(Metrics.reconcileDuration),
        Effect.ensuring(tellSeen),
      );
    });

  const ownWakeTrace = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.withSpan("UnitReconciler.wakePass", { root: true }),
      Effect.withTracerEnabled(true),
    );

  const passing = Effect.fn("UnitReconciler.pass")(function* <S>(
    unit: LockedUnit<S>,
    tellSeen: Effect.Effect<void>,
    woken: boolean,
  ) {
    const unitId = yield* unit.value;
    const traced = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      woken ? ownWakeTrace(effect) : effect;
    const readAt = yield* now;
    const found = yield* readDb.read(ReconcileRows.read(unitId, startOf, readAt));
    if (Option.isNone(found)) {
      yield* traced(forget(unitId));
      return null;
    }
    const read = found.value;
    const inspected = yield* inspect(unitId);
    // Just resumed, its deadline is still the one from before the pause.
    const seen =
      inspected !== null && pauses.has(unitId) ? { ...inspected, paused: true } : inspected;
    const clock = yield* now;
    const memory = memoryOf(unitId);
    const watched = yield* Ref.get(engineNow);
    const engineSeen = { ...watched, recovering: (yield* enginePhase.current) !== "ready" };
    const plan = Decisions.decide(read.rows, seen, engineSeen, memory, clock);
    // No container has the name, or a different one than recorded: the record follows the name.
    const moved = (seen?.containerId ?? null) !== read.appliedContainerId;
    const quiet = Decisions.isQuiet(plan);
    const admits = entersWait(read, plan, memory);
    // A woken pass that would only find what the last one found starts no trace.
    const idle =
      quiet && !read.unconfirmed && !moved && plan.action._tag === "none" && !plan.healthy;
    const rest = Effect.gen(function* () {
      if (!quiet || read.unconfirmed || moved) {
        const runId = yield* Ids.make("run");
        const budget: { over: BudgetExceeded | null } = { over: null };
        yield* recordFor(
          unitId,
          Effect.gen(function* () {
            budget.over = admits ? yield* overBudget(unitId) : null;
            if (budget.over !== null) return [];
            return yield* ReconcileRows.record({
              read,
              plan,
              holder: seen?.containerId ?? null,
              at: clock.wall,
              runId,
              spanOf: spanOf(unitId),
            });
          }),
        );
        if (budget.over !== null) {
          yield* startFailed(unitId, { reuse: false, operationId: null }, budget.over);
          yield* tellSeen;
          return { ...plan, wakeAt: memoryOf(unitId).due };
        }
      }
      if (plan.healthy && (yield* readDb.read(ReconcileRows.haltAlerted(unitId)))) {
        yield* recordFor(unitId, ReconcileRows.resolveHalt(unitId, clock.wall));
      }
      // Only after the record commits: if it was refused, the next pass judges the same evidence
      // again.
      const planned = admits ? { ...plan.memory, admitted: true } : plan.memory;
      memories.set(unitId, merged(memory, planned, memoryOf(unitId)));
      if (plan.state !== null || plan.close !== null || plan.ready || plan.readyLate) {
        yield* wakeWaiting;
      }
      yield* tellSeen;
      if (!quiet) {
        yield* trace(unitId, read, plan, seen);
        yield* tellPlan(unitId, plan, clock.mono);
      }
      if (plan.action._tag !== "none") yield* Metrics.reconcileAction(plan.action._tag);
      yield* act(unit, read, plan);
      return plan;
    });
    return yield* idle ? rest : traced(rest);
  });

  const through = (unitId: Ids.UnitId, plan: Decisions.Plan) =>
    Effect.map(now, (clock) => {
      if (Decisions.awaitsStart(plan) || Supervision.holdsSlot(memoryOf(unitId), clock.mono))
        return;
      owed.units?.delete(unitId);
    });

  /** Runs one pass under the unit's lock; `false` once the unit is gone. Failed passes retry. */
  const runPass = (unitId: Ids.UnitId, woken = false) =>
    settled(unitId, Effect.asSome(unitLocks.withKey(unitId, (unit) => pass(unit, woken))), woken);

  /** Runs a pass unless one is running or a person's action holds the unit (it passes after). */
  const tryPass = (unitId: Ids.UnitId) =>
    settled(
      unitId,
      unitLocks.tryKey(unitId, (unit) => pass(unit)),
    );

  const settled = (
    unitId: Ids.UnitId,
    passed: Effect.Effect<
      Option.Option<Decisions.Plan | null>,
      Effect.Error<ReturnType<typeof pass>>
    >,
    woken = false,
  ): Effect.Effect<boolean> =>
    passed.pipe(
      Effect.tap((done) =>
        Option.match(done, {
          onNone: () => wake(unitId),
          onSome: (plan) =>
            Effect.andThen(
              Effect.sync(() => failures.delete(unitId)),
              arm(unitId, plan?.wakeAt ?? null),
            ).pipe(Effect.andThen(plan === null ? Effect.void : through(unitId, plan))),
        }),
      ),
      Effect.tap((done) => (Option.isSome(done) ? queue.passed(unitId) : Effect.void)),
      Effect.map((done) =>
        Option.match(done, { onNone: () => true, onSome: (plan) => plan !== null }),
      ),
      Effect.catch((error) => {
        const report = Effect.gen(function* () {
          const count = (failures.get(unitId) ?? 0) + 1;
          failures.set(unitId, count);
          const delayMs = Math.min(RETRY_BASE_MS * 2 ** (count - 1), RETRY_MAX_MS);
          yield* logger.emit(
            "unit.reconcile.failed",
            { unitId, reason: error._tag, delayMs },
            "warn",
          );
          yield* arm(unitId, (yield* now).mono + delayMs);
          yield* queue.passed(unitId);
          return true;
        });
        // A woken pass may have failed before it traced anything: its warning goes in a failed
        // trace of its own, so that it has one to be found in.
        return woken
          ? report.pipe(
              Effect.andThen(Effect.fail(error)),
              ownWakeTrace,
              Effect.orElseSucceed(() => true),
            )
          : report;
      }),
    );

  return { runPass, pass, tryPass };
});

export type UnitPasses = Effect.Success<ReturnType<typeof makeUnitPasses>>;
