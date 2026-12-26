import { Ids } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import { type ContainerInspect, ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { inspectUnitContainer } from "@alloco/runtime/engine/UnitContainer.ts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as AppliedContainers from "#catalog/AppliedContainers.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import { ReadDb } from "#store/ReadDb.ts";

import * as EngineTime from "../EngineTime.ts";
import * as GracefulStop from "../GracefulStop.ts";
import * as Decisions from "./Decisions.ts";
import type { LockedUnit } from "./ReconcilerState.ts";

/**
 * An inspection blocks on the container lock while a start holds it; after this, the pass
 * retries.
 */
const INSPECT_TIMEOUT = Duration.seconds(5);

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

export const makeUnitContainers = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const engine = yield* Engine;
  const managed = yield* ManagedFiles;

  const graceful = yield* GracefulStop.make;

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

  return { stopContainer, inspect, runningContainer, unitContainer };
});

export type UnitContainers = Effect.Success<typeof makeUnitContainers>;
