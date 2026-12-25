import { Ids } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { Authorizer } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { Conflict } from "#store/StoreErrors.ts";

import type { UnitReconciler } from "../UnitReconciler.ts";
import type { UnitContainers } from "./ContainerInspection.ts";
import type { PowerIntents } from "./PowerIntents.ts";
import * as ReconcileRows from "./ReconcileRows.ts";
import type { ReconcilerState } from "./ReconcilerState.ts";
import type { UnitStarts } from "./StartAdmission.ts";
import type { UnitLoops } from "./UnitLoops.ts";

type Shape = UnitReconciler["Service"];

interface PowerActionsDependencies {
  readonly views: ReconcilerState["views"];
  readonly quiesced: UnitLoops["quiesced"];
  readonly starter: UnitStarts["starter"];
  readonly admit: PowerIntents["admit"];
  readonly refreshView: ReconcilerState["refreshView"];
  readonly memories: ReconcilerState["memories"];
  readonly memoryOf: ReconcilerState["memoryOf"];
  readonly runningContainer: UnitContainers["runningContainer"];
  readonly prepareStop: PowerIntents["prepareStop"];
  readonly settleStop: PowerIntents["settleStop"];
  readonly startNow: PowerIntents["startNow"];
}

export const makePowerActions = Effect.fnUntraced(function* ({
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
}: PowerActionsDependencies) {
  const authorizer = yield* Authorizer;

  /** The unit's run as its view last recorded it; `null` unless the unit is running. */
  const runningRun = (unitId: Ids.UnitId) =>
    Effect.map(SubscriptionRef.get(views), (current) => {
      const view = current.get(unitId);
      return view?.state === "running" ? (view.run?.runId ?? null) : null;
    });

  const actorOf = (proof: { readonly actor: PrincipalLoader.Actor }) =>
    PrincipalLoader.actorKey(proof.actor);

  const start: Shape["start"] = Effect.fn("UnitReconciler.start")(function* (principal, unitId) {
    // Check access first, so a refused caller learns nothing about the unit's volumes.
    yield* authorizer
      .admits(principal, [{ action: "power.start", targets: { unit: unitId } }])
      .pipe(Effect.catchTags({ Invalid: Effect.die }));
    // Interrupt any pass in progress (e.g. a crash restart stuck in an engine start) for the
    // person's start.
    return yield* quiesced(unitId, () =>
      Effect.gen(function* () {
        yield* starter.preflight(unitId);
        const admitted = yield* authorizer.run(
          principal,
          "power.start",
          { unit: unitId },
          (proof) => admit(proof.targets.unit, { actor: actorOf(proof), operationId: null }),
        );
        yield* refreshView(unitId);
        // A start leaves a running unit's run alone; otherwise it names the run it admitted.
        return (yield* runningRun(unitId)) ?? admitted;
      }),
    );
  });

  /**
   * In the authorizer's transaction: records who asked in History; the next pass starts the unit.
   */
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
        Effect.sync(() => memories.set(unitId, { ...memoryOf(unitId), startAnyway: actor })),
      ],
    };
  });

  // Admitted first: a refused caller must not interrupt the unit's pass.
  const cancelWait: Shape["cancelWait"] = (principal, unitId) =>
    Effect.andThen(
      authorizer
        .admits(principal, [{ action: "power.start", targets: { unit: unitId } }])
        .pipe(Effect.catchTags({ Invalid: Effect.die })),
      quiesced(unitId, () =>
        authorizer.run(principal, "power.start", { unit: unitId }, (proof) =>
          startAnyway(proof.targets.unit, actorOf(proof)),
        ),
      ),
    );

  const stop: Shape["stop"] = (principal, unitId) =>
    quiesced(unitId, (unit) =>
      Effect.gen(function* () {
        const containerId = yield* runningContainer(unitId);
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

  const restart: Shape["restart"] = (principal, unitId) =>
    quiesced(unitId, (unit) =>
      Effect.gen(function* () {
        const containerId = yield* runningContainer(unitId);
        const actor = yield* authorizer.run(principal, "power.restart", { unit: unitId }, (proof) =>
          // Record wanted `running` before stopping, so a crash between the stop and the start
          // leaves the unit to be started again.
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

  return { start, stop, restart, cancelWait };
});
