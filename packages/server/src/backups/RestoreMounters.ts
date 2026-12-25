import { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { affectedMountersOf } from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { UnitReconciler } from "#units/UnitReconciler.ts";
import * as VolumeMounters from "#units/VolumeMounters.ts";

import { refuseLost, type BackupScratch } from "./BackupScratch.ts";
import { type Mounter, specs } from "./BackupStepStates.ts";

interface RestoreMountersDependencies {
  readonly unitsOf: BackupScratch["unitsOf"];
  readonly prepared: BackupScratch["prepared"];
  readonly writers: Effect.Success<typeof VolumeMounters.make>;
}

export const makeRestoreMounters = Effect.fnUntraced(function* ({
  unitsOf,
  prepared,
  writers,
}: RestoreMountersDependencies) {
  const readDb = yield* ReadDb;
  const reconciler = yield* UnitReconciler;

  /** How a restore quiesces its volume: stop every mounter, readers included, recording none. */
  const restoreQuiet = Effect.fn("BackupSteps.restoreQuiet")(function* (volumeId: Ids.VolumeId) {
    const mounters = yield* readDb.read(affectedMountersOf(volumeId));
    const options: VolumeMounters.QuietOptions = {
      allowed: unitsOf(mounters),
      how: "restore",
      reason: "Stopped for a restore.",
      record: false,
    };
    return options;
  });

  /**
   * Records then stops every running or paused mounter, so `start` can restore them. A lost volume
   * is refused before anything stops; a mounter the restore may not stop blocks it.
   */
  const stop = StepDefinitions.define(specs.stop, {
    run: Effect.fn("BackupSteps.stop")(function* (context, input, checkpoint) {
      const { target } = yield* prepared(input.volumeId);
      const options = yield* restoreQuiet(input.volumeId);
      const found = yield* writers
        .survey(context, [target], options)
        .pipe(Effect.catchTags({ VolumeLost: refuseLost }));
      const saved = yield* checkpoint.read;
      if (Option.isNone(saved)) {
        const mounters = Arr.filterMap(found, (writer) =>
          writer.resumeTo === "stopped"
            ? Result.failVoid
            : Result.succeed<Mounter>({ unit: writer.writer, state: writer.resumeTo }),
        );
        yield* checkpoint.write({ mounters });
      }
      yield* writers.quiesceAll(context.holdUnit, found, options.reason);
    }),
    cleanup: (context, input) => putBackUnreplaced(context, input),
  });

  const stoppedBy = Effect.fn("BackupSteps.stoppedBy")(function* (
    context: { readonly operationId: Ids.OperationId; readonly stepIdx: number },
    volumeId: Ids.VolumeId,
  ) {
    const state = yield* VolumeMounters.earlierState(readDb, specs.stop, {
      operationId: context.operationId,
      beforeIdx: context.stepIdx,
      matches: (input) => input.volumeId === volumeId,
    });
    return Option.isSome(state) ? state.value.mounters : [];
  });

  type Placement = Pick<StepDefinitions.CleanupContext, "operationId" | "holdUnit">;

  const putBack = Effect.fn("BackupSteps.putBack")(function* (
    context: Placement,
    mounter: Mounter,
  ) {
    yield* reconciler.startFor(mounter.unit, { operationId: context.operationId });
    if (mounter.state === "paused") {
      const hold = yield* context.holdUnit(mounter.unit);
      yield* reconciler.pauseFor(hold);
    }
  });

  const keepStopped = (context: Placement, mounter: Mounter) =>
    Effect.flatMap(context.holdUnit(mounter.unit), (hold) =>
      reconciler.stopFor(hold, {
        reason: "Kept stopped after a restore.",
        wanted: "stopped",
      }),
    );

  /**
   * If the restore ends before `replace` started writing, nothing changed: whichever step ended it
   * and why (failure or abandon), the mounters `stop` stopped are restored to how they were. Once
   * `replace` may have written, the volume no longer holds what they ran on, so they stay stopped
   * for a person. Restoring a mounter twice is harmless, so every step's cleanup does it.
   */
  const putBackUnreplaced = Effect.fn("BackupSteps.putBackUnreplaced")(function* (
    context: StepDefinitions.CleanupContext,
    input: { readonly volumeId: Ids.VolumeId },
  ) {
    if (context.reason !== "abandon") return;
    const mounters = yield* stoppedBy(
      { operationId: context.operationId, stepIdx: context.stepIdx + 1 },
      input.volumeId,
    );
    const put = (yield* replaceWrote(context.operationId, input.volumeId)) ? keepStopped : putBack;
    yield* Effect.forEach(mounters, (mounter) => put(context, mounter), {
      concurrency: 1,
      discard: true,
    });
  });

  const replaceWrote = Effect.fn("BackupSteps.replaceWrote")(function* (
    operationId: Ids.OperationId,
    volumeId: Ids.VolumeId,
  ) {
    return yield* VolumeMounters.earlierState(readDb, specs.replace, {
      operationId,
      beforeIdx: Number.POSITIVE_INFINITY,
      matches: (input) => input.volumeId === volumeId,
    }).pipe(
      Effect.map(Option.exists((found) => found.phase !== "fetched")),
      Effect.catchTags({ StepFailed: () => Effect.succeed(true) }),
    );
  });

  const start = StepDefinitions.define(specs.start, {
    run: Effect.fn("BackupSteps.start")(function* (context, input) {
      const mounters = yield* stoppedBy(context, input.volumeId);
      const put = input.keepStopped ? keepStopped : putBack;
      yield* Effect.forEach(mounters, (mounter) => put(context, mounter), {
        concurrency: 1,
        discard: true,
      });
    }),
  });

  return { putBackUnreplaced, restoreQuiet, stop, start };
});

export type RestoreMounters = Effect.Success<ReturnType<typeof makeRestoreMounters>>;
