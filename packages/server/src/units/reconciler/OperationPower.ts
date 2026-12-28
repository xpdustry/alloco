import { Ids } from "@alloco/contract";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { Freezer } from "@alloco/runtime/engine/EngineTypes.ts";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";

import { Authorizer } from "#access/Authorizer.ts";
import { edges } from "#catalog/UnitRows.ts";
import * as Holds from "#ops/Holds.ts";
import { requireComplete } from "#storage/VolumeRows.ts";
import { stillOverCap, type Usage } from "#storage/VolumeService.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";

import * as StartOrder from "../StartOrder.ts";
import type { UnitReconciler } from "../UnitReconciler.ts";
import { NOT_ENOUGH_BUDGET, DISK_LIMIT_CAUSE } from "./Causes.ts";
import type { UnitContainers } from "./ContainerInspection.ts";
import type { PowerIntents } from "./PowerIntents.ts";
import * as ReconcileRows from "./ReconcileRows.ts";
import { SYSTEM, now, type ReconcilerState } from "./ReconcilerState.ts";
import { causeOf } from "./StartAdmission.ts";
import * as Supervision from "./Supervision.ts";
import type { UnitLoops } from "./UnitLoops.ts";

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

type Shape = UnitReconciler["Service"];

interface OperationPowerDependencies {
  readonly quiesced: UnitLoops["quiesced"];
  readonly startNow: PowerIntents["startNow"];
  readonly unitContainer: UnitContainers["unitContainer"];
  readonly unitLocks: ReconcilerState["unitLocks"];
  readonly memories: ReconcilerState["memories"];
  readonly memoryOf: ReconcilerState["memoryOf"];
  readonly pauses: ReconcilerState["pauses"];
  readonly recordFor: ReconcilerState["recordFor"];
  readonly wakeWaiting: ReconcilerState["wakeWaiting"];
  readonly wake: UnitLoops["wake"];
  readonly runningContainer: UnitContainers["runningContainer"];
  readonly prepareStop: PowerIntents["prepareStop"];
  readonly settleStop: PowerIntents["settleStop"];
}

export const makeOperationPower = Effect.fnUntraced(function* ({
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
}: OperationPowerDependencies) {
  const readDb = yield* ReadDb;
  const engine = yield* Engine;
  const authorizer = yield* Authorizer;
  const logger = yield* Logger;
  const commits = yield* CommitCoordinator;

  const startFor: Shape["startFor"] = (unitId, by) =>
    quiesced(unitId, (unit) => startNow(unit, { actor: SYSTEM, operationId: by.operationId }));

  const containerNow = (unitId: Ids.UnitId) =>
    unitContainer(unitId).pipe(Effect.map(Option.getOrNull));

  /** Gives a resumed unit's unready run the time it was paused for back. */
  const extendReadiness = Effect.fnUntraced(function* (unitId: Ids.UnitId) {
    const pausedMs = yield* unitLocks.withKey(unitId, () =>
      Effect.sync(() => {
        const pause = pauses.get(unitId);
        if (pause === undefined || pause.until === null) return 0;
        const lost = pause.until - pause.since;
        memories.set(unitId, Supervision.extended(memoryOf(unitId), lost, pause.until));
        pauses.delete(unitId);
        return lost;
      }),
    );
    if (pausedMs === 0) return;
    yield* recordFor(unitId, ReconcileRows.extendReadiness(unitId, pausedMs)).pipe(Effect.ignore);
    yield* wake(unitId);
    yield* wakeWaiting;
  });

  const resumed = (unitId: Ids.UnitId) =>
    Effect.map(now, ({ mono }) => {
      const pause = pauses.get(unitId);
      if (pause?.until === null) pauses.set(unitId, { ...pause, until: mono });
    });

  const whilePaused: Shape["whilePaused"] = Effect.fn("UnitReconciler.whilePaused")(
    function* (holds, atMost, use) {
      const taken = new Map<Ids.UnitId, Freezer>();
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
        ).pipe(Effect.flatMap((frozen) => (frozen ? Effect.void : Effect.never)));
      const pause = ({ hold, freezer }: (typeof holds)[number]) =>
        unitLocks.withKey(hold.unitId, () =>
          Effect.gen(function* () {
            yield* readDb.read(Holds.recheck(hold));
            const { mono } = yield* now;
            taken.set(hold.unitId, freezer);
            pauses.set(hold.unitId, { since: mono, until: null });
            yield* freeze(freezer);
          }),
        );
      // Neither the unit's lock nor the store is asked: either may be waiting for a full disk.
      const thaw = Effect.suspend(() =>
        Effect.forEach(
          Arr.filter(Array.from(taken), ([unitId]) => pauses.get(unitId)?.until === null),
          ([unitId, freezer]) => Effect.exit(Effect.andThen(engine.thaw(freezer), resumed(unitId))),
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
      const ended = yield* Effect.forEach(holds, pause, { concurrency: 1, discard: true }).pipe(
        Effect.andThen(Effect.asSome(use)),
        Effect.raceFirst(deadline),
        Effect.onExit(() => resume),
        Effect.exit,
      );
      yield* Effect.forEach(taken.keys(), extendReadiness, { concurrency: 1, discard: true });
      return yield* ended;
    },
  );

  const pauseFor: Shape["pauseFor"] = (hold) =>
    unitLocks.withKey(hold.unitId, () =>
      Effect.gen(function* () {
        yield* readDb.read(Holds.recheck(hold));
        const found = yield* containerNow(hold.unitId);
        if (found !== null && found.state.running && !found.state.paused) {
          yield* engine.pauseContainer(found.id);
        }
      }),
    );

  const unpauseFor: Shape["unpauseFor"] = (unitId) =>
    unitLocks
      .withKey(unitId, () =>
        Effect.gen(function* () {
          const found = yield* containerNow(unitId);
          if (found !== null && found.state.paused) yield* engine.unpauseContainer(found.id);
          yield* resumed(unitId);
        }),
      )
      .pipe(Effect.andThen(extendReadiness(unitId)));

  /** Stops a unit the budget cannot fit, keeps it wanted running, and retries later. */
  const notEnoughBudget = Effect.fn("UnitReconciler.notEnoughBudget")(function* (
    unitId: Ids.UnitId,
  ) {
    const clock = yield* now;
    memories.set(unitId, Supervision.startFailed(memoryOf(unitId), clock.mono));
    yield* recordFor(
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
    ).pipe(Effect.ignore);
    yield* wake(unitId);
    return NOT_ENOUGH_BUDGET;
  });

  const startAllFor: Shape["startAllFor"] = Effect.fn("UnitReconciler.startAllFor")(
    function* (unitIds, by) {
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
    },
  );

  const stopFor: Shape["stopFor"] = (hold, options) =>
    quiesced(hold.unitId, (unit) =>
      Effect.gen(function* () {
        const containerId = yield* runningContainer(hold.unitId);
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

  const restartFor: Shape["restartFor"] = Effect.fn("UnitReconciler.restartFor")(function* (hold) {
    yield* readDb.read(requireComplete({ unit: hold.unitId }));
    yield* stopFor(hold, { reason: "Restarting." });
    yield* quiesced(hold.unitId, (unit) =>
      Effect.andThen(
        readDb.read(Holds.recheck(hold)),
        Effect.asVoid(startNow(unit, { actor: SYSTEM, operationId: hold.operationId })),
      ),
    );
  });

  const stopForDiskLimit: Shape["stopForDiskLimit"] = Effect.fn("UnitReconciler.stopForDiskLimit")(
    function* (unitId, runId, measured) {
      const over = yield* quiesced(unitId, (unit) =>
        Effect.gen(function* () {
          const containerId = yield* runningContainer(unitId);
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
    },
  );

  return {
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
