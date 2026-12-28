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
      reason: Catalog.STOPPED_FOR_RESTORE,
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
      yield* writers.quiesceAll(context.holdUnit, found, options);
    }),
    cleanup: (context, input) => putBack(context, input),
  });

  type Placement = Pick<StepDefinitions.CleanupContext, "operationId" | "holdUnit">;

  const place = Effect.fn("BackupSteps.place")(function* (
    context: Placement,
    mounter: Mounter,
    ending: RestoreDecision.Ending,
  ) {
    const placement = RestoreDecision.placementOf(mounter.state, ending);
    if (placement === "leave") return;
    if (placement === "keepStopped") {
      const hold = yield* context.holdUnit(mounter.unit);
      return yield* reconciler.stopFor(hold, {
        reason: "Kept stopped after a restore.",
        wanted: "stopped",
      });
    }
    const by = { operationId: context.operationId };
    yield* placement === "resume"
      ? reconciler.startAllFor([mounter.unit], by)
      : reconciler.startFor(mounter.unit, by);
    if (placement === "startPaused") {
      const hold = yield* context.holdUnit(mounter.unit);
      yield* reconciler.pauseFor(hold);
    }
  });

  const placeAll = Effect.fn("BackupSteps.placeAll")(function* (
    context: Placement,
    volumeId: Ids.VolumeId,
    abandoned: boolean,
  ) {
    const { operationId } = context;
    const where = {
      operationId,
      beforeIdx: Number.POSITIVE_INFINITY,
      matches: (input: { readonly volumeId: Ids.VolumeId }) => input.volumeId === volumeId,
    };
    const stopped = yield* VolumeMounters.earlierState(readDb, specs.stop, where);
    if (Option.isNone(stopped)) return;
    const starting = yield* VolumeMounters.earlierStep(readDb, specs.start, where);
    const ending: RestoreDecision.Ending = {
      phase: yield* phaseOf(where),
      keepStopped: Option.exists(starting, ({ input }) => input.keepStopped),
      abandoned,
    };
    yield* Effect.forEach(stopped.value.mounters, (mounter) => place(context, mounter, ending), {
      concurrency: 1,
      discard: true,
    });
  });

  /** A record that cannot be read counts as `writing`: the volume may hold anything. */
  const phaseOf = (where: {
    readonly operationId: Ids.OperationId;
    readonly beforeIdx: number;
    readonly matches: (input: { readonly volumeId: Ids.VolumeId }) => boolean;
  }) =>
    VolumeMounters.earlierState(readDb, specs.replace, where).pipe(
      Effect.map(Option.match({ onNone: () => null, onSome: (found) => found._tag })),
      Effect.catchTags({ StepFailed: () => Effect.succeed("writing" as const) }),
    );

  /** Placing a mounter twice is harmless, so every step's cleanup does it. */
  const putBack = (
    context: StepDefinitions.CleanupContext,
    input: { readonly volumeId: Ids.VolumeId },
  ) => (context.reason === "abandon" ? placeAll(context, input.volumeId, true) : Effect.void);

  const start = StepDefinitions.define(specs.start, {
    run: (context, input) => placeAll(context, input.volumeId, false),
    cleanup: putBack,
  });

  return { putBack, restoreQuiet, stop, start };
});

export type RestoreMounters = Effect.Success<ReturnType<typeof makeRestoreMounters>>;
