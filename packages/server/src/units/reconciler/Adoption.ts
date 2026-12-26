import { Logger } from "@alloco/core/observability/Logger.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ContainerSummary } from "@alloco/runtime/engine/EngineTypes.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { straysOf } from "@alloco/runtime/engine/UnitContainer.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as AppliedContainers from "#catalog/AppliedContainers.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";

import type { UnitReconciler } from "../UnitReconciler.ts";
import type { EngineWatch } from "./EngineEvents.ts";
import * as ReconcileRows from "./ReconcileRows.ts";
import type { ReconcilerState } from "./ReconcilerState.ts";
import type { UnitLoops } from "./UnitLoops.ts";
import type { UnitPasses } from "./UnitPasses.ts";

/**
 * Containers with a unit's labels but not its name, from the latest list. alloco never treats
 * them as the unit's and never stops or removes them; it only reports them.
 */
export interface Strays {
  /** When the engine last listed them; `null` before the first list. */
  readonly observedAt: number | null;
  readonly containers: ReadonlyArray<ContainerSummary>;
}

type Shape = UnitReconciler["Service"];

interface AdoptionDependencies {
  readonly refreshAll: ReconcilerState["refreshAll"];
  readonly views: ReconcilerState["views"];
  readonly owed: ReconcilerState["owed"];
  readonly addUnseen: ReconcilerState["addUnseen"];
  readonly watchEngine: EngineWatch["watchEngine"];
  readonly queue: ReconcilerState["queue"];
  readonly wake: UnitLoops["wake"];
  readonly tryPass: UnitPasses["tryPass"];
  readonly ensureLoop: UnitLoops["ensureLoop"];
}

export const makeAdoption = Effect.fnUntraced(function* ({
  refreshAll,
  views,
  owed,
  addUnseen,
  watchEngine,
  queue,
  wake,
  tryPass,
  ensureLoop,
}: AdoptionDependencies) {
  const commits = yield* CommitCoordinator;
  const logger = yield* Logger;
  const readDb = yield* ReadDb;
  const engine = yield* Engine;

  const booted = yield* Ref.make(false);

  const strays = yield* Ref.make<Strays>({ observedAt: null, containers: [] });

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
      yield* refreshAll.pipe(Effect.tapError(() => Ref.set(booted, false)));
      const read = yield* SubscriptionRef.get(views);
      owed.units = new Set(
        Arr.map(
          Arr.filter(Array.from(read.values()), (unit) => unit.wanted === "running"),
          (unit) => unit.unitId,
        ),
      );
    } else {
      // Units made since are woken too. The others keep what memory learned of them.
      yield* addUnseen.pipe(Effect.ignore);
    }
    yield* watchEngine;
    const current = yield* SubscriptionRef.get(views);
    if (first || gathered) yield* queue.gather(current.keys());
    yield* Effect.forEach(current.keys(), wake, { concurrency: 1, discard: true });
  });

  const boot: Shape["boot"] = wakeAll(false);
  const engineBack: Shape["engineBack"] = wakeAll(true);

  const startsPending: Shape["startsPending"] = Effect.sync(
    () => owed.units === null || owed.units.size > 0,
  );

  /**
   * Updates the strays from a fresh list; if listing fails, keeps the previous strays and
   * timestamp.
   */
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

  const reconcileAll: Shape["reconcileAll"] = Effect.gen(function* () {
    yield* refreshAll.pipe(Effect.ignore);
    yield* listServers;
    const current = yield* SubscriptionRef.get(views);
    yield* Effect.forEach(
      current.keys(),
      (unitId) => Effect.andThen(tryPass(unitId), ensureLoop(unitId)),
      { concurrency: 1, discard: true },
    );
  });

  const sweep: Shape["sweep"] = Effect.gen(function* () {
    const known = new Set((yield* SubscriptionRef.get(views)).keys());
    yield* refreshAll.pipe(Effect.ignore);
    yield* listServers;
    // The `boot` before this woke every server it knew: wake those the refresh found since.
    const current = yield* SubscriptionRef.get(views);
    yield* Effect.forEach(
      Arr.filter(Array.from(current.keys()), (unitId) => !known.has(unitId)),
      wake,
      { concurrency: 1, discard: true },
    );
  });

  return { boot, engineBack, reconcileAll, sweep, startsPending, strays };
});
