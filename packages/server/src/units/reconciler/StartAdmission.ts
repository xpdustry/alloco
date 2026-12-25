import { Events, Ids } from "@alloco/contract";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import type { EngineFailure } from "@alloco/runtime/engine/EngineErrors.ts";
import type { HostFsError, SymlinkRefused } from "@alloco/runtime/host/HostErrors.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";
import * as Str from "effect/String";

import * as Alerts from "#ops/AlertService.ts";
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

import type { DiskLimitExceeded } from "../UnitErrors.ts";
import { DISK_LIMIT_CAUSE, NOT_ENOUGH_BUDGET } from "./Causes.ts";
import type { BudgetAdmission } from "./PowerIntents.ts";
import * as ReconcileRows from "./ReconcileRows.ts";
import { now, SYSTEM, type LockedUnit, type ReconcilerState } from "./ReconcilerState.ts";
import * as StartUnit from "./StartUnit.ts";
import * as Supervision from "./Supervision.ts";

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

/**
 * Unit states that already count against the budget. A crash restart or reboot recovery from these
 * states skips re-admission, so lowering a budget never evicts a server that is already running;
 * a start that waited for its dependencies or its turn in between remembers that it came from
 * one (`Supervision.Memory.admitted`). `starting` is excluded because a crash before
 * `admitOwnStart` leaves it unadmitted.
 */
const ADMITTED_STATES: ReadonlySet<Events.UnitState> = new Set(["running", "stopping"]);

interface UnitStartsDependencies {
  readonly memories: ReconcilerState["memories"];
  readonly memoryOf: ReconcilerState["memoryOf"];
  readonly policy: ReconcilerState["policy"];
  readonly admittedRuns: ReconcilerState["admittedRuns"];
  readonly startedBy: ReconcilerState["startedBy"];
  readonly recordFor: ReconcilerState["recordFor"];
  readonly wakeWaiting: ReconcilerState["wakeWaiting"];
  readonly tell: ReconcilerState["tell"];
  readonly starting: ReconcilerState["starting"];
  readonly refreshView: ReconcilerState["refreshView"];
}

export const makeUnitStarts = Effect.fnUntraced(function* ({
  memories,
  memoryOf,
  policy,
  admittedRuns,
  startedBy,
  recordFor,
  wakeWaiting,
  tell,
  starting,
  refreshView,
}: UnitStartsDependencies) {
  const broker = yield* Effect.serviceOption(ConsoleBroker);
  const commits = yield* CommitCoordinator;
  const logger = yield* Logger;
  const readDb = yield* ReadDb;

  const starter = yield* StartUnit.make();

  const spanOf =
    (unitId: Ids.UnitId) => (run: { readonly containerId: string; readonly generation: number }) =>
      Option.match(broker, {
        onNone: () => null,
        onSome: (found) => found.runLines(unitId, run.containerId, run.generation) ?? null,
      });

  /** Admits a start that is not yet counted, against the organisation's budget. */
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

  /**
   * Handles a start that ran nothing: records the unit stopped with the reason (kept in History
   * and sent to whoever asked), and backs off the next attempt.
   */
  const startFailed = Effect.fn("UnitReconciler.startFailed")(function* (
    unitId: Ids.UnitId,
    request: { readonly reuse: boolean; readonly operationId: Ids.OperationId | null },
    error: StartFailure,
  ) {
    const reason = causeOf(error);
    const clock = yield* now;
    memories.set(unitId, Supervision.startFailed(memoryOf(unitId), clock.mono, policy));
    admittedRuns.delete(unitId);
    const actor = startedBy.get(unitId) ?? SYSTEM;
    yield* recordFor(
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
    ).pipe(Effect.ignore);
    yield* logger.emit("unit.start.failed", { unitId, reason, error: error._tag }, "error");
    yield* wakeWaiting;
    if (request.reuse) yield* tell({ _tag: "restartFailed", unitId, reason });
  });

  const startAction = Effect.fn("UnitReconciler.startAction")(function* <S>(
    unit: LockedUnit<S>,
    read: ReconcileRows.Read,
    request: {
      readonly reuse: boolean;
      /**
       * A crash restart that recreates the container to apply saved changes; History records this.
       */
      readonly applies?: boolean;
      readonly admission?: BudgetAdmission<NoInfer<S>>;
      readonly operationId: Ids.OperationId | null;
    },
  ) {
    const unitId = yield* unit.value;
    const generation = read.rows.generation + 1;
    // The run is given the wait of the process its container runs: the saved one, unless reused.
    const { timeoutMs } = request.reuse ? read.rows.readiness : read.rows.savedReadiness;
    memories.set(unitId, Supervision.slotted(memoryOf(unitId), (yield* now).mono, timeoutMs));
    const setStarting = (on: boolean) =>
      Effect.andThen(
        Effect.sync(() => (on ? starting.add(unitId) : starting.delete(unitId))),
        refreshView(unitId),
      );
    const launched = yield* Effect.gen(function* () {
      yield* starter.preflight(unitId);
      const counted = ADMITTED_STATES.has(read.rows.state) || memoryOf(unitId).admitted;
      if (request.admission?.unit !== unit && !counted) yield* admitOwnStart(unitId);
      return yield* starter.start(unitId, {
        reuse: request.reuse,
        operationId: request.operationId,
        generation,
        starting: setStarting,
      });
    }).pipe(Effect.tapError((error) => startFailed(unitId, request, error)));
    if (launched._tag === "alreadyRunning") return { _tag: "alreadyRunning" } as const;
    const reserved = admittedRuns.get(unitId);
    admittedRuns.delete(unitId);
    const runId = reserved ?? (yield* Ids.make("run"));
    const clock = yield* now;
    const ready = (yield* readDb.read(ReconcileRows.readinessOf(unitId))).type === "running";
    const readyBy = memoryOf(unitId).readyBy ?? clock.mono + timeoutMs;
    yield* recordFor(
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
        // A run that is ready as it opens may be the last one a unit started without was missing.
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
    ).pipe(Effect.ensuring(setStarting(false)));
    const started = Supervision.seen(
      Supervision.ran(memoryOf(unitId)),
      launched.containerId,
      launched.engineStartedAt,
      clock.mono,
    );
    const ran: Supervision.Memory = ready ? { ...started, slot: "none" } : started;
    memories.set(
      unitId,
      launched.oomBaseline === null
        ? ran
        : Supervision.oomSampled(ran, {
            containerId: launched.containerId,
            generation,
            oomKill: launched.oomBaseline,
          }),
    );
    yield* wakeWaiting;
    if (request.reuse || request.applies === true) {
      yield* tell({ _tag: "restarted", unitId, outcome: "started" });
    }
    return { _tag: "started", runId, containerId: launched.containerId } as const;
  });

  return { startAction, spanOf, startFailed, starter };
});

export type UnitStarts = Effect.Success<ReturnType<typeof makeUnitStarts>>;
