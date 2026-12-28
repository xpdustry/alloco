import { Events, Ids } from "@alloco/contract";
import { Logger } from "@alloco/core/observability/Logger.ts";
import * as Metrics from "@alloco/core/observability/Metrics.ts";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { EngineFailure } from "@alloco/runtime/engine/EngineErrors.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import type { HostFsError, SymlinkRefused } from "@alloco/runtime/host/HostErrors.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";
import * as Str from "effect/String";

import * as Alerts from "#ops/Alerts.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import { type BudgetExceeded, OperationBusy } from "#ops/OperationErrors.ts";
import type { TemplateError } from "#storage/StorageErrors.ts";
import { type CommitFailure, CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import {
  Conflict,
  type Invalid,
  type SecretDecryptError,
  type SecretNotFound,
  type StoreFailure,
} from "#store/StoreErrors.ts";

import { EngineAvailability } from "../EngineAvailability.ts";
import type { DiskLimitExceeded } from "../UnitErrors.ts";
import * as UnitProbes from "../UnitProbes.ts";
import type { Options } from "../UnitReconciler.ts";
import { DISK_LIMIT_CAUSE, NOT_ENOUGH_BUDGET } from "./Causes.ts";
import * as Decisions from "./Decisions.ts";
import { now, SYSTEM, type LockedUnit, type ReconcilerContext } from "./ReconcilerContext.ts";
import * as ReconcileRows from "./ReconcileRows.ts";
import { afterPass, ready as readySlot } from "./StartSlot.ts";
import * as StartUnit from "./StartUnit.ts";
import * as Supervision from "./Supervision.ts";

export class BudgetAdmission<S> {
  readonly #unit: LockedUnit<S>;

  constructor(unit: LockedUnit<S>) {
    this.#unit = unit;
  }

  get unit() {
    return this.#unit;
  }
}

export type StartFailure =
  | Conflict
  | EngineFailure
  | StoreFailure
  | CommitFailure
  | HostFsError
  | SymlinkRefused
  | TemplateError
  | Invalid
  | SecretNotFound
  | SecretDecryptError
  | DiskLimitExceeded
  | BudgetExceeded
  | OperationBusy
  | SqlError.SqlError;

const isEventScope = Schema.is(Events.EventScope);

const personScopeOf = (actor: string): Events.EventScope | null =>
  Str.startsWith("person:")(actor) && isEventScope(actor) ? actor : null;

export const causeOf = (error: { readonly _tag: string; readonly message: string }) => {
  if (error._tag === "BudgetExceeded") return NOT_ENOUGH_BUDGET;
  if (error._tag === "DiskLimitExceeded") return DISK_LIMIT_CAUSE;
  return Str.isNonEmpty(error.message) ? error.message : "The start failed.";
};

const ADMITTED_STATES: ReadonlySet<Events.UnitState> = new Set(["running", "stopping"]);

const NOT_CAPTURED: Decisions.ProbeAnswer = {
  ok: false,
  detail: "The console of this run is not captured yet.",
};

const CONSOLE_PAGES = 4;
const CONSOLE_PAGE_LINES = 5000;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30_000;

const seenFields = (seen: Decisions.ObservedContainer | null) => ({
  containerId: seen?.containerId ?? null,
  running: seen?.running ?? false,
  startedAt: seen?.startedAt?.toString() ?? null,
});

const entersWait = (read: ReconcileRows.Read, plan: Decisions.Plan, memory: Supervision.Memory) =>
  Decisions.awaitsStart(plan) && !memory.admitted && !BudgetUsage.holdsBudget(read.rows.state);

export const makeReconcilerPasses = Effect.fnUntraced(function* (
  ctx: ReconcilerContext,
  options: Options,
) {
  const broker = yield* Effect.serviceOption(ConsoleBroker);
  const commits = yield* CommitCoordinator;
  const logger = yield* Logger;
  const readDb = yield* ReadDb;
  const engine = yield* Engine;
  const enginePhase = yield* EngineAvailability;
  const starter = yield* StartUnit.make();
  const probe = options.probe ?? UnitProbes.live;

  const spanOf =
    (unitId: Ids.UnitId) => (run: { readonly containerId: string; readonly generation: number }) =>
      Option.match(broker, {
        onNone: () => null,
        onSome: (found) => found.runLines(unitId, run.containerId, run.generation) ?? null,
      });

  const admitOwnStart = (unitId: Ids.UnitId) =>
    commits.commit(
      Effect.gen(function* () {
        const unit = yield* ReconcileRows.readUnit(unitId);
        if (Option.isNone(unit)) {
          return yield* Conflict.make({
            code: "unit_not_startable",
            detail: "The server no longer exists.",
          });
        }
        yield* BudgetUsage.admitUnit(unitId, unit.value.limits);
        return { result: undefined };
      }),
    );

  const startFailed = Effect.fn("UnitReconciler.startFailed")(function* (
    unitId: Ids.UnitId,
    request: { readonly reuse: boolean; readonly operationId: Ids.OperationId | null },
    error: StartFailure,
  ) {
    const reason = causeOf(error);
    const clock = yield* now;
    ctx.memories.set(unitId, Supervision.startFailed(ctx.memoryOf(unitId), clock.mono));
    ctx.admittedRuns.delete(unitId);
    const actor = ctx.startedBy.get(unitId) ?? SYSTEM;
    yield* ctx
      .recordFor(
        unitId,
        Effect.gen(function* () {
          const state = yield* ReconcileRows.changeState({
            unitId,
            state: "stopped",
            cause: reason,
            at: clock.wall,
          });
          const history = yield* ReconcileRows.appendHistory({
            unitId,
            actor: SYSTEM,
            verb: "unit.start.failed",
            detail: { reason },
            at: clock.wall,
            operationId: request.operationId,
          });
          const personal = personScopeOf(actor);
          const told: ReadonlyArray<Events.EventDraft> =
            personal === null
              ? []
              : [
                  {
                    type: "unit.start.failed",
                    at: DateTime.makeUnsafe(clock.wall),
                    scope: personal,
                    resourceId: unitId,
                    revision: null,
                    data: { reason, actor },
                  },
                ];
          return [...state, history, ...told];
        }),
      )
      .pipe(Effect.ignore);
    yield* logger.emit("unit.start.failed", { unitId, reason, error: error._tag }, "error");
    yield* ctx.wakeWaiting;
    if (request.reuse) yield* ctx.tell({ _tag: "restartFailed", unitId, reason });
  });

  const startAction = Effect.fn("UnitReconciler.startAction")(function* <S>(
    unit: LockedUnit<S>,
    read: ReconcileRows.Read,
    request: {
      readonly reuse: boolean;
      readonly applies?: boolean;
      readonly admission?: BudgetAdmission<NoInfer<S>>;
      readonly operationId: Ids.OperationId | null;
    },
  ) {
    const unitId = yield* unit.value;
    const generation = read.rows.generation + 1;
    const { timeoutMs } = request.reuse ? read.rows.readiness : read.rows.savedReadiness;
    ctx.memories.set(
      unitId,
      Supervision.slotted(ctx.memoryOf(unitId), (yield* now).mono, timeoutMs),
    );
    const setStarting = (on: boolean) =>
      Effect.andThen(
        Effect.sync(() => (on ? ctx.starting.add(unitId) : ctx.starting.delete(unitId))),
        ctx.refreshView(unitId),
      );
    const launched = yield* Effect.gen(function* () {
      yield* starter.preflight(unitId);
      const counted = ADMITTED_STATES.has(read.rows.state) || ctx.memoryOf(unitId).admitted;
      if (request.admission?.unit !== unit && !counted) yield* admitOwnStart(unitId);
      return yield* starter.start(unitId, {
        reuse: request.reuse,
        operationId: request.operationId,
        generation,
        starting: setStarting,
      });
    }).pipe(
      Effect.tapError((error) =>
        error._tag === "RunEndUnread" ? Effect.void : startFailed(unitId, request, error),
      ),
    );
    if (launched._tag === "alreadyRunning") return { _tag: "alreadyRunning" } as const;
    const reserved = ctx.admittedRuns.get(unitId);
    ctx.admittedRuns.delete(unitId);
    const runId = reserved ?? (yield* Ids.make("run"));
    const clock = yield* now;
    const ready = (yield* readDb.read(ReconcileRows.readinessOf(unitId))).type === "running";
    const readyBy = ctx.memoryOf(unitId).slot.readyBy ?? clock.mono + timeoutMs;
    yield* ctx
      .recordFor(
        unitId,
        Effect.gen(function* () {
          yield* ReconcileRows.openRun(
            {
              runId,
              unitId,
              containerId: launched.containerId,
              generation,
              engineStartedAt: launched.engineStartedAt,
              span: spanOf(unitId)({ containerId: launched.containerId, generation }),
              ready,
              readyBy: clock.wall + readyBy - clock.mono,
            },
            clock.wall,
          );
          const state = yield* ReconcileRows.writeState({
            unitId,
            state: "running",
            cause: null,
            at: clock.wall,
            runId,
          });
          const settled = ready ? yield* Alerts.settleWaits(clock.wall) : [];
          const applied =
            request.applies === true
              ? [
                  yield* ReconcileRows.appendHistory({
                    unitId,
                    actor: SYSTEM,
                    verb: "unit.restarted.applied",
                    detail: {},
                    at: clock.wall,
                  }),
                ]
              : [];
          return [state, ...settled, ...applied];
        }),
      )
      .pipe(Effect.ensuring(setStarting(false)));
    const started = Supervision.seen(
      Supervision.ran(ctx.memoryOf(unitId)),
      launched.containerId,
      launched.engineStartedAt,
      clock.mono,
    );
    ctx.memories.set(unitId, ready ? { ...started, ...readySlot(started.slot) } : started);
    yield* ctx.wakeWaiting;
    if (request.reuse || request.applies === true) {
      yield* ctx.tell({ _tag: "restarted", unitId, outcome: "started" });
    }
    return { _tag: "started", runId, containerId: launched.containerId } as const;
  });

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
    let cursor = ctx.memoryOf(unitId).probeSeq ?? first - 1;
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
    ctx.memories.set(unitId, { ...ctx.memoryOf(unitId), probeSeq: cursor });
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
    const at = yield* Clock.currentTimeMillis;
    yield* ctx.recordFor(
      unitId,
      ReconcileRows.recordReadiness(unitId, run.runId, { ready: answer.ok, probe: answer }, at),
    );
    if (!answer.ok) return;
    const memory = ctx.memoryOf(unitId);
    ctx.memories.set(unitId, { ...memory, ...readySlot(memory.slot) });
    yield* ctx.wakeWaiting;
    yield* ctx.wake(unitId);
  });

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
      configPending: read.rows.configPending,
      ...seenFields(seen),
    });

  const tellPlan = (unitId: Ids.UnitId, plan: Decisions.Plan, mono: number) => {
    const counted = plan.close?.cause === "crash" || plan.close?.cause === "after OOM";
    const due = plan.memory.restart.due;
    return counted && plan.state?.state === "starting" && due !== null
      ? ctx.tell({ _tag: "restartScheduled", unitId, delayMs: Math.max(0, due - mono) })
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
          ctx.wake(unitId),
        );
      case "stop":
        return yield* ctx
          .stopContainer(unit, action.containerId)
          .pipe(
            Effect.andThen(
              plan.row === "stopIntent"
                ? Effect.void
                : ctx.tell({ _tag: "driftStopped", unitId, containerId: action.containerId }),
            ),
            Effect.andThen(ctx.wake(unitId)),
          );
      case "start":
        return yield* startAction(unit, read, {
          reuse: action.reuse,
          applies: action.applies,
          operationId: null,
        }).pipe(Effect.ignore, Effect.andThen(ctx.wake(unitId)));
      case "probe":
        return yield* probing(unitId, read);
    }
  });

  const overBudget = Effect.fn("UnitReconciler.overBudget")(function* (unitId: Ids.UnitId) {
    const unit = yield* ReconcileRows.readUnit(unitId);
    if (Option.isNone(unit)) return null;
    return yield* BudgetUsage.admitUnit(unitId, unit.value.limits).pipe(
      Effect.as(null),
      Effect.catchTags({ BudgetExceeded: (error) => Effect.succeed(error) }),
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
    const found = yield* readDb.read(ReconcileRows.read(unitId, ctx.startOf, readAt));
    if (Option.isNone(found)) {
      yield* traced(ctx.forget(unitId));
      return null;
    }
    const read = found.value;
    const inspected = yield* ctx.inspect(unitId);
    const seen =
      inspected !== null && ctx.pauses.has(unitId) ? { ...inspected, paused: true } : inspected;
    const clock = yield* now;
    const memory = ctx.memoryOf(unitId);
    const engineSeen = { recovering: (yield* enginePhase.current) !== "ready" };
    const plan = Decisions.decide(read.rows, seen, engineSeen, memory, clock);
    const moved = (seen?.containerId ?? null) !== read.appliedContainerId;
    const quiet = Decisions.isQuiet(plan);
    const admits = entersWait(read, plan, memory);
    const idle =
      quiet && !read.unconfirmed && !moved && plan.action._tag === "none" && !plan.healthy;
    const rest = Effect.gen(function* () {
      if (!quiet || read.unconfirmed || moved) {
        const runId = yield* Ids.make("run");
        const budget: { over: BudgetExceeded | null } = { over: null };
        yield* ctx.recordFor(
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
          return { ...plan, wakeAt: ctx.memoryOf(unitId).restart.due };
        }
      }
      if (plan.healthy && (yield* readDb.read(ReconcileRows.haltAlerted(unitId)))) {
        yield* ctx.recordFor(unitId, ReconcileRows.resolveHalt(unitId, clock.wall));
      }
      const planned = admits ? { ...plan.memory, admitted: true } : plan.memory;
      ctx.memories.set(unitId, {
        ...planned,
        slot: afterPass(memory.slot, planned.slot, ctx.memoryOf(unitId).slot),
      });
      if (plan.state !== null || plan.close !== null || plan.ready || plan.readyLate) {
        yield* ctx.wakeWaiting;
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

  const pass = <S>(unit: LockedUnit<S>, woken = false) =>
    Effect.flatMap(unit.value, (unitId) => {
      const tellSeen = ctx.takeUnseen(unitId);
      return passing(unit, tellSeen, woken).pipe(
        Metrics.timed(Metrics.reconcileDuration),
        Effect.ensuring(tellSeen),
      );
    });

  const through = (unitId: Ids.UnitId, plan: Decisions.Plan) =>
    Effect.map(now, (clock) => {
      if (Decisions.awaitsStart(plan) || Supervision.holdsSlot(ctx.memoryOf(unitId), clock.mono))
        return;
      ctx.owed.units?.delete(unitId);
    });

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
          onNone: () => ctx.wake(unitId),
          onSome: (plan) =>
            Effect.andThen(
              Effect.sync(() => ctx.failures.delete(unitId)),
              ctx.arm(unitId, plan?.wakeAt ?? null),
            ).pipe(Effect.andThen(plan === null ? Effect.void : through(unitId, plan))),
        }),
      ),
      Effect.tap((done) => (Option.isSome(done) ? ctx.queue.passed(unitId) : Effect.void)),
      Effect.map((done) =>
        Option.match(done, { onNone: () => true, onSome: (plan) => plan !== null }),
      ),
      Effect.catch((error) => {
        const report = Effect.gen(function* () {
          const count = (ctx.failures.get(unitId) ?? 0) + 1;
          ctx.failures.set(unitId, count);
          const delayMs = Math.min(RETRY_BASE_MS * 2 ** (count - 1), RETRY_MAX_MS);
          yield* logger.emit(
            "unit.reconcile.failed",
            { unitId, reason: error._tag, delayMs },
            "warn",
          );
          yield* ctx.arm(unitId, (yield* now).mono + delayMs);
          yield* ctx.queue.passed(unitId);
          return true;
        });
        return woken
          ? report.pipe(
              Effect.andThen(Effect.fail(error)),
              ownWakeTrace,
              Effect.orElseSucceed(() => true),
            )
          : report;
      }),
    );

  const runPass = (unitId: Ids.UnitId, woken = false) =>
    settled(
      unitId,
      Effect.asSome(ctx.unitLocks.withKey(unitId, (unit) => pass(unit, woken))),
      woken,
    );

  const tryPass = (unitId: Ids.UnitId) =>
    settled(
      unitId,
      ctx.unitLocks.tryKey(unitId, (unit) => pass(unit)),
    );

  return { startAction, spanOf, startFailed, starter, runPass, pass, tryPass };
});

export type ReconcilerPasses = Effect.Success<ReturnType<typeof makeReconcilerPasses>>;
export type UnitStarts = Pick<
  ReconcilerPasses,
  "startAction" | "spanOf" | "startFailed" | "starter"
>;
