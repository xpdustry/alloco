import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { BackupSteps } from "#backups/BackupSteps.ts";
import type { specs as backupSpecs } from "#backups/BackupStepStates.ts";
import { BuildSteps, type specs as buildSpecs } from "#builds/BuildSteps.ts";
import * as OperationRunner from "#ops/OperationRunner.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { RecipeSteps, type specs as recipeSpecs } from "#recipes/RecipeSteps.ts";
import * as FileSteps from "#storage/files/WorkerSteps.ts";
import { VolumeProvisioner, type specs as volumeSpecs } from "#storage/VolumeProvisioner.ts";
import { UnitSteps, type specs as unitSpecs } from "#units/UnitSteps.ts";

type Values<A> = A[keyof A];

declare module "#ops/StepDefinitions.ts" {
  interface SpecGroups {
    readonly backups: Values<typeof backupSpecs>;
    readonly builds: Values<typeof buildSpecs>;
    readonly files: Values<typeof FileSteps.specs>;
    readonly recipes: Values<typeof recipeSpecs>;
    readonly units: Values<typeof unitSpecs>;
    readonly volumes: Values<typeof volumeSpecs>;
  }
}

export const registry = Effect.gen(function* () {
  const provisioner = yield* VolumeProvisioner;
  const files = yield* FileSteps.steps;
  const backups = yield* BackupSteps;
  const recipes = yield* RecipeSteps;
  const units = yield* UnitSteps;
  const builds = yield* BuildSteps;
  const { combine } = StepDefinitions;
  const steps = combine(
    combine(provisioner.steps, files),
    combine(combine(backups.steps, recipes.steps), combine(units.steps, builds.steps)),
  );
  const merged: StepDefinitions.ProductionRegistry = {
    steps,
    resumeWriters: recipes.resumeWriters,
  };
  return merged;
});

export const layer = Layer.unwrap(Effect.map(registry, OperationRunner.layer));
