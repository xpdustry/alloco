import { Catalog, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { affectedMountersOf } from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { UnitReconciler } from "#units/UnitReconciler.ts";
import * as VolumeMounters from "#units/VolumeMounters.ts";

import { refuseLost, type BackupScratch } from "./BackupScratch.ts";
import { type Mounter, specs } from "./BackupStepStates.ts";
import * as RestoreDecision from "./RestoreDecision.ts";

const WantedRow = Schema.Struct({ id: Ids.UnitId, wanted_state: Catalog.WantedState });

const wantedMounters = (volume: Ids.VolumeId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id, wanted_state FROM unit
      WHERE deleted_at IS NULL AND id IN (SELECT unit_id FROM mount WHERE volume_id = ${volume})
      ORDER BY name
    `.pipe(Rows.all(WantedRow)),
  );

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
   * Records every mounter that wants to run, then stops the live ones. A lost volume is refused
   * before anything stops; a mounter the restore may not stop blocks it.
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
        const wanted = yield* readDb.read(wantedMounters(input.volumeId));
        const observed = new Map(Arr.map(found, (writer) => [writer.writer, writer.resumeTo]));
        const mounters = Arr.filterMap(wanted, (row) => {
          const state = RestoreDecision.recorded(
            row.wanted_state,
            observed.get(row.id) ?? "stopped",
          );
          return state === null
            ? Result.failVoid
            : Result.succeed<Mounter>({ unit: row.id, state });
        });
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

  const place = Effect.fn("BackupSteps.place")(function* (
    context: Placement,
    mounter: Mounter,
    outcome: RestoreDecision.Outcome,
  ) {
    const placement = RestoreDecision.placementOf(mounter.state, outcome);
    if (placement === "leave") return;
    if (placement === "keepStopped") {
      const hold = yield* context.holdUnit(mounter.unit);
      return yield* reconciler.stopFor(hold, {
        reason: "Kept stopped after a restore.",
        wanted: "stopped",
      });
    }
    yield* reconciler.startFor(mounter.unit, { operationId: context.operationId });
    if (placement === "startPaused") {
      const hold = yield* context.holdUnit(mounter.unit);
      yield* reconciler.pauseFor(hold);
    }
  });

  const placeAll = Effect.fn("BackupSteps.placeAll")(function* (
    context: Placement & { readonly stepIdx: number },
    volumeId: Ids.VolumeId,
    outcome: RestoreDecision.Outcome,
  ) {
    const mounters = yield* stoppedBy(context, volumeId);
    yield* Effect.forEach(mounters, (mounter) => place(context, mounter, outcome), {
      concurrency: 1,
      discard: true,
    });
  });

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
    const wrote = yield* replaceWrote(context.operationId, input.volumeId);
    yield* placeAll({ ...context, stepIdx: context.stepIdx + 1 }, input.volumeId, {
      _tag: wrote ? "partial" : "untouched",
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
    run: (context, { volumeId, keepStopped }) =>
      placeAll(context, volumeId, { _tag: "replaced", keepStopped, abandoned: false }),
    cleanup: (context, { volumeId, keepStopped }) =>
      context.reason === "abandon"
        ? placeAll(context, volumeId, { _tag: "replaced", keepStopped, abandoned: true })
        : Effect.void,
  });

  return { putBackUnreplaced, restoreQuiet, stop, start };
});

export type RestoreMounters = Effect.Success<ReturnType<typeof makeRestoreMounters>>;
