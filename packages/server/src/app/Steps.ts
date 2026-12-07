/**
 * Registers every zone's operation step handlers once and wires `resumeWriters` so missing or
 * unknown step cleanups still unquiesce writers.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { BuildSteps } from "#builds/BuildSteps.ts";
import { BackupSteps } from "#lifecycle/BackupSteps.ts";
import { RecipeSteps } from "#lifecycle/RecipeSteps.ts";
import { UnitSteps } from "#lifecycle/UnitSteps.ts";
import * as OperationRunner from "#ops/OperationRunner.ts";
import * as Steps from "#ops/Steps.ts";
import * as FileSteps from "#storage/files/WorkerSteps.ts";
import { VolumeProvisioner } from "#storage/VolumeProvisioner.ts";

export const registry = Effect.gen(function* () {
  const provisioner = yield* VolumeProvisioner;
  const files = yield* FileSteps.steps;
  const backups = yield* BackupSteps;
  const recipes = yield* RecipeSteps;
  const units = yield* UnitSteps;
  const builds = yield* BuildSteps;
  const steps = yield* Steps.merge(
    provisioner.steps,
    files,
    backups.steps,
    recipes.steps,
    units.steps,
    builds.steps,
  );
  const merged: Steps.StepRegistry = { steps, resumeWriters: recipes.resumeWriters };
  return merged;
});

export const layer = Layer.unwrap(Effect.map(registry, OperationRunner.layer));
