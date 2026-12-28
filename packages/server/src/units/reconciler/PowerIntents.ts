import { Events, Ids } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { Authorizer } from "#access/Authorizer.ts";
import * as Alerts from "#ops/AlertService.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import * as Locks from "#ops/Locks.ts";
import { OperationBusy } from "#ops/OperationErrors.ts";
import { requireComplete } from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict } from "#store/StoreErrors.ts";

import type { StartOutcome } from "../UnitReconciler.ts";
import type { UnitContainers } from "./ContainerInspection.ts";
import * as ReconcileRows from "./ReconcileRows.ts";
import { type LockedUnit, now, type ReconcilerState } from "./ReconcilerState.ts";
import type { StartFailure, UnitStarts } from "./StartAdmission.ts";
import * as Supervision from "./Supervision.ts";
import type { UnitPasses } from "./UnitPasses.ts";

class BudgetAdmission<S> {
  readonly #unit: LockedUnit<S>;

  constructor(unit: LockedUnit<S>) {
    this.#unit = unit;
  }

  get unit() {
    return this.#unit;
  }
}

export type { BudgetAdmission };

const StateRow = Schema.Struct({ observed_state: Schema.NullOr(Events.UnitState) });

interface PowerIntentsDependencies {
  readonly admittedRuns: ReconcilerState["admittedRuns"];
  readonly memories: ReconcilerState["memories"];
  readonly memoryOf: ReconcilerState["memoryOf"];
  readonly startOf: ReconcilerState["startOf"];
  readonly startedBy: ReconcilerState["startedBy"];
  readonly refreshView: ReconcilerState["refreshView"];
  readonly stopContainer: UnitContainers["stopContainer"];
  readonly pass: UnitPasses["pass"];
  readonly arm: ReconcilerState["arm"];
  readonly wakeWaiting: ReconcilerState["wakeWaiting"];
  readonly startAction: UnitStarts["startAction"];
}

export const makePowerIntents = Effect.fnUntraced(function* ({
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
}: PowerIntentsDependencies) {
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;

  /** Records the start intent in the caller's transaction: wanted running, within budget. */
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
    const { wall: at, mono } = yield* now;
    yield* ReconcileRows.setWanted(unitId, "running", at);
    yield* BudgetUsage.admitUnit(unitId, unit.limits);
    const current = yield* ReadSql.use(
      (sql) => sql`SELECT observed_state FROM unit WHERE id = ${unitId}`,
    ).pipe(Rows.one(StateRow));
    const state =
      current.observed_state === "running"
        ? []
        : yield* ReconcileRows.changeState({ unitId, state: "starting", cause: null, at });
    const reserved = admittedRuns.get(unitId);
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
          memories.set(unitId, Supervision.admitted(memoryOf(unitId), mono));
          startedBy.set(unitId, by.actor);
          if (pendingRunId !== null) admittedRuns.set(unitId, pendingRunId);
          else admittedRuns.delete(unitId);
        }),
      ],
    };
  });

  /** Records the stop intent before any signal; refused while another operation holds the unit. */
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
    // Already stopped and already wanted as asked: a no-op stop records nothing.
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
    // A unit no longer wanted running holds nobody back, whether or not its state changed.
    const settled = stop.wanted === null ? [] : yield* Alerts.settleWaits(at);
    return {
      result: undefined,
      events: [...state, ...settled, history],
      hotUpdates: [
        Effect.sync(() => {
          admittedRuns.delete(unitId);
        }),
      ],
    };
  });

  /** After the intent: stops the container, then a pass records it. */
  const settleStop = Effect.fn("UnitReconciler.settleStop")(function* <S>(
    unit: LockedUnit<S>,
    containerId: string | null,
  ) {
    const unitId = yield* unit.value;
    yield* refreshView(unitId);
    if (containerId !== null) yield* stopContainer(unit, containerId);
    const plan = yield* pass(unit);
    yield* arm(unitId, plan?.wakeAt ?? null);
    // A stop of a unit that was not running is recorded whole by its intent, so the pass has no
    // change to tell: the units that start after this one learn of it here.
    yield* wakeWaiting;
  });

  /** Admits the start for `by` and starts now, ignoring dependencies. */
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
    yield* refreshView(unitId);
    const attempt = Effect.gen(function* () {
      const readAt = yield* now;
      const found = yield* readDb.read(ReconcileRows.read(unitId, startOf, readAt));
      if (Option.isNone(found)) {
        return yield* Conflict.make({
          code: "unit_not_startable",
          detail: "The server no longer exists.",
        });
      }
      return yield* startAction(unit, found.value, {
        reuse: false,
        admission,
        operationId: by.operationId,
      });
    });
    const launch: Effect.Effect<StartOutcome, StartFailure, S> = Effect.catchTags(attempt, {
      RunEndUnread: () =>
        pass(unit).pipe(
          Effect.tap(() =>
            Effect.map(now, ({ mono }) => {
              // The crash the pass counted came before the start that was asked for.
              memories.set(unitId, Supervision.admitted(memoryOf(unitId), mono));
            }),
          ),
          Effect.andThen(Effect.suspend(() => launch)),
        ),
    });
    const started = yield* launch;
    // Already running: let the pass adopt it as the unit's run.
    if (started._tag === "alreadyRunning") yield* pass(unit);
    return started;
  });

  return { admit, prepareStop, settleStop, startNow };
});

export type PowerIntents = Effect.Success<ReturnType<typeof makePowerIntents>>;
