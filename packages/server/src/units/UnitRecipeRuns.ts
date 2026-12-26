import { Ids, Access, type Events } from "@alloco/contract";
import type { Recipe } from "@alloco/contract/recipe-format";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { backupSteps, refuseIfDestinationGone } from "#backups/BackupPlans.ts";
import { fetchUnit } from "#catalog/UnitRows.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import * as Locks from "#ops/Locks.ts";
import { type RecipePhase, RECIPE_STEPS } from "#recipes/RecipeSteps.ts";
import { requireComplete } from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";

import type { UnitChangeCommits } from "./UnitChangeCommits.ts";
import {
  type Ready,
  otherWriters,
  prepareAll,
  recipeRun,
  refuseNewWriters,
} from "./UnitChangePlans.ts";
import { invalid, runningRecipe, mountsOf } from "./UnitSpecs.ts";
import { UNIT_STEPS } from "./UnitSteps.ts";

interface UnitRecipeRunsDependencies {
  readonly workerImage: string;
  readonly commitOperation: UnitChangeCommits["commitOperation"];
}

export const makeUnitRecipeRuns = Effect.fnUntraced(function* ({
  workerImage,
  commitOperation,
}: UnitRecipeRunsDependencies) {
  const readDb = yield* ReadDb;

  /** The recipe's wipe set; refused if it touches a volume the unit mounts read-only. */
  const refuseReadOnlyWipe = (
    recipe: Recipe,
    mounts: ReadonlyArray<{ readonly target: string; readonly read_only: 0 | 1 }>,
  ) => {
    const blocked = Arr.findFirst(recipe.wipe, (entry) => {
      const target = Arr.findFirst(recipe.volumes, (volume) => volume.name === entry.volume).pipe(
        Option.map((volume) => volume.target),
        Option.getOrNull,
      );
      return Arr.some(mounts, (mount) => mount.target === target && mount.read_only === 1);
    });
    return Option.isSome(blocked)
      ? Effect.fail(invalid(`The wipe set's ${blocked.value.volume} volume is mounted read-only.`))
      : Effect.void;
  };

  /**
   * Install, update or reinstall: checks the values the run hands its workers, asks the registry
   * for the server's image again, prepares the unit's volumes, stops their writers, takes a
   * verified safety backup of each writable volume (except on install), and wipes the wipe set on
   * a reinstall. The server restarts on the image found.
   */
  const runRecipe = Effect.fn("UnitChanges.runRecipe")(function* (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
    phase: RecipePhase,
    ready: Ready = () => Effect.void,
  ) {
    const plan = yield* readDb.read(
      Effect.gen(function* () {
        const located = yield* fetchUnit(unitId);
        const { revision, recipe } = yield* runningRecipe(located.unit.id, located.unit.recipeId);
        const mounts = yield* mountsOf(unitId);
        if (phase === "reinstall") yield* refuseReadOnlyWipe(recipe, mounts);
        const writable = Arr.map(
          Arr.filter(mounts, (mount) => mount.read_only === 0),
          (mount) => mount.volume_id,
        );
        const writers = yield* otherWriters(unitId, writable);
        const backups =
          phase === "install"
            ? []
            : yield* Effect.forEach(
                writable,
                (volume) => backupSteps(volume, "safety", workerImage, false),
                {
                  concurrency: 1,
                },
              );
        return { located, revision, recipe, mounts, writable, writers, backups };
      }),
    );
    const { located, revision, recipe, mounts, writable, writers, backups } = plan;
    const kind = `unit.${phase}`;
    return yield* commitOperation(
      principal,
      {
        action: "power.update",
        targets: { unit: unitId },
        request: { phase },
        kind,
        unitId,
        scope: Access.unitScope(unitId),
        checks: [
          ...Arr.map(writers, (unit) => ({ action: "power.restart" as const, targets: { unit } })),
          ...Arr.map(backups, (backup) => ({
            action: "backup.create" as const,
            targets: { volume: backup.volume.id },
          })),
        ],
        locks: [
          Locks.unitLock(unitId),
          ...Arr.map(mounts, (mount) => Locks.volumeLock(mount.volume_id)),
          ...Arr.map(writers, Locks.unitLock),
        ],
        steps: [
          { tag: RECIPE_STEPS.check, input: { unitId, recipeRevisionId: revision } },
          { tag: UNIT_STEPS.repin, input: { unitId } },
          ...prepareAll(
            unitId,
            Arr.map(mounts, (mount) => ({ volumeId: mount.volume_id, target: mount.target })),
            located.unit.kind === "game",
            workerImage,
          ),
          ...recipeRun(
            unitId,
            revision,
            recipe,
            phase,
            writable,
            workerImage,
            [
              ...Arr.flatMap(backups, (backup) => backup.steps),
              ...(phase === "reinstall"
                ? [{ tag: RECIPE_STEPS.wipe, input: { unitId, recipeRevisionId: revision } }]
                : []),
            ],
            [{ tag: UNIT_STEPS.repinned, input: { unitId } }],
          ),
        ],
        write: Effect.fn("UnitChanges.recheckWriters")(function* () {
          yield* requireComplete({ unit: unitId });
          yield* refuseNewWriters(unitId, writable, writers);
          for (const backup of backups) {
            yield* refuseIfDestinationGone(backup.destination);
          }
          const current = yield* fetchUnit(located.unit.id);
          // Its workers run at the server's limits, which the run's lock holds from the budget.
          yield* BudgetUsage.admitUnit(unitId, current.unit.limits);
          const none: ReadonlyArray<Events.EventDraft> = [];
          return none;
        }),
      },
      ready,
    );
  });

  return { runRecipe };
});
