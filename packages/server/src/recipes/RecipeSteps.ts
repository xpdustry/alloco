/**
 * The operation steps that run a recipe on a server: check the values its workers get, stop what
 * writes to the server's volumes, wipe, run each install step, and start again what was stopped.
 * Each step quiets the volumes itself, since a server can have come back while alloco was down.
 */
import { Ids, OperationSteps } from "@alloco/contract";
import { type Recipe, variableOf } from "@alloco/contract/recipe-format";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import * as Environment from "#catalog/Environment.ts";
import * as Journal from "#ops/Journal.ts";
import { StepFailed } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { fetchVolume, writersOf } from "#storage/VolumeRows.ts";
import { VolumeWrites } from "#storage/VolumeWrites.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Secrets } from "#store/Secrets.ts";
import * as ContainerSpec from "#units/ContainerSpec.ts";
import { UnitReconciler } from "#units/UnitReconciler.ts";
import * as VolumeMounters from "#units/VolumeMounters.ts";

import { recipeAt } from "./RecipeRevisions.ts";
import * as StepCompiler from "./StepCompiler.ts";

export const RECIPE_STEPS = OperationSteps.RECIPE;

const RecipePhase = Schema.Literals(["install", "update", "reinstall"]);
export type RecipePhase = typeof RecipePhase.Type;

const OfUnit = Schema.Struct({ unitId: Ids.UnitId });
const OfRecipe = Schema.Struct({ ...OfUnit.fields, recipeRevisionId: Ids.RecipeRevisionId });
const StepInput = Schema.Struct({
  ...OfRecipe.fields,
  phase: RecipePhase,
  index: Schema.Int,
  workerImage: Schema.String,
});

export const specs = {
  check: StepDefinitions.spec(RECIPE_STEPS.check, OfRecipe, Schema.Never),
  stopWriters: StepDefinitions.spec(RECIPE_STEPS.stopWriters, OfUnit, Schema.Never),
  wipe: StepDefinitions.spec(RECIPE_STEPS.wipe, OfRecipe, Schema.Never),
  step: StepDefinitions.spec(RECIPE_STEPS.step, StepInput, Schema.Never),
  restartWriters: StepDefinitions.spec(RECIPE_STEPS.restartWriters, OfUnit, Schema.Never),
};

const failed = (reason: string) => StepFailed.make({ reason });

export const RecipeSteps = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const engine = yield* Engine;
  const host = yield* Host;
  const secrets = yield* Secrets;
  const reconciler = yield* UnitReconciler;
  const writes = yield* VolumeWrites;
  const { whileQuiet, resumeAll } = yield* VolumeMounters.make;

  const recipeOf = (revision: Ids.RecipeRevisionId) => readDb.read(recipeAt(revision));
  const inputsOf = (unit: Ids.UnitId) => readDb.read(ContainerSpec.readInputs(unit, "desired"));

  const volumesOf = Effect.fn("RecipeSteps.volumesOf")(function* (unit: Ids.UnitId) {
    const { mounts } = yield* inputsOf(unit);
    return yield* Effect.forEach(
      mounts,
      Effect.fnUntraced(function* ({ volumeId, target, readOnly, preparation: { engineVolume } }) {
        const { allocation } = yield* readDb.read(fetchVolume(volumeId));
        if (engineVolume === undefined || allocation === null) {
          return yield* failed(`the volume at ${target} is not prepared`);
        }
        return { volumeId, target, readOnly, engineVolume, directory: allocation.directory };
      }),
      { concurrency: 1 },
    );
  });
  type Volumes = Effect.Success<ReturnType<typeof volumesOf>>;

  /**
   * Runs `effect` while nothing else writes to the server's volumes. The writers of a volume it
   * mounts read-only keep running: the operation locked, and may restart, only the others.
   */
  const quietly = Effect.fn("RecipeSteps.quietly")(function* <A, E, R>(
    context: StepDefinitions.StepContext,
    unitId: Ids.UnitId,
    volumes: Volumes,
    effect: Effect.Effect<A, E, R>,
  ) {
    const written = Arr.filter(volumes, ({ readOnly }) => !readOnly);
    const writers = yield* readDb.read(
      Effect.forEach(written, ({ volumeId }) => writersOf(volumeId), { concurrency: 1 }),
    );
    const ids = Arr.sort(Arr.dedupe(Arr.map(volumes, ({ volumeId }) => volumeId)), Str.Order);
    return yield* whileQuiet(
      context,
      written,
      {
        allowed: [unitId, ...Arr.map(Arr.flatten(writers), (writer) => writer.unitId)],
        how: "recipe",
        reason: "Stopped while its recipe runs.",
        record: true,
      },
      Arr.reduceRight(ids, effect, (inner, volume) => writes.exclusive(volume, inner)),
    );
  });

  const valuesOf = Effect.fn("RecipeSteps.valuesOf")(function* (
    recipe: Recipe,
    { variables }: ContainerSpec.SpecInputs,
  ) {
    const declared = Arr.filter(variables, ({ key }) => variableOf(recipe, key) !== undefined);
    const opened = yield* Effect.forEach(
      Environment.secretsOf(declared),
      ({ version }) =>
        Effect.map(secrets.decryptVersion(version), (secret) => [version, secret] as const),
      { concurrency: 1 },
    );
    const env = yield* ContainerSpec.requireEnv(declared, new Map(opened));
    return yield* Effect.fromResult(StepCompiler.resolveValues(recipe, env));
  });

  /** Refuses values a worker could not run with before anything stops or changes. */
  const check = StepDefinitions.define(specs.check, {
    run: Effect.fn("RecipeSteps.check")(function* (_context, input) {
      const recipe = yield* recipeOf(input.recipeRevisionId);
      const inputs = yield* inputsOf(input.unitId);
      yield* valuesOf(recipe, inputs);
    }),
  });

  const stopWriters = StepDefinitions.define(specs.stopWriters, {
    run: Effect.fn("RecipeSteps.stopWriters")(function* (context, { unitId }) {
      const volumes = yield* volumesOf(unitId);
      yield* quietly(context, unitId, volumes, Effect.void);
    }),
  });

  const wipe = StepDefinitions.define(specs.wipe, {
    destructive: true,
    run: Effect.fn("RecipeSteps.wipe")(function* (context, { unitId, recipeRevisionId }) {
      const recipe = yield* recipeOf(recipeRevisionId);
      const volumes = yield* volumesOf(unitId);
      const remove = Effect.fnUntraced(function* ({ volume, path }: Recipe["wipe"][number]) {
        const refused = (why: string) => failed(`refusing to wipe ${volume}:${path}: ${why}`);
        const target = recipe.volumes.find(({ name }) => name === volume)?.target;
        const mounted = volumes.find((each) => each.target === target);
        if (mounted === undefined) return yield* refused("not mounted");
        if (mounted.readOnly) return yield* refused("mounted read-only");
        const outcome = yield* host
          .removePath(mounted.directory, path)
          .pipe(Effect.mapError((error) => refused(error.message)));
        if (outcome !== "missing") yield* host.invalidateDiskUsageCache(mounted.directory);
        if (outcome === "kept") return yield* refused("something wrote into it while it went");
      });
      yield* quietly(
        context,
        unitId,
        volumes,
        Effect.forEach(recipe.wipe, remove, { concurrency: 1, discard: true }),
      );
    }),
  });

  const step = StepDefinitions.define(specs.step, {
    destructive: true,
    run: Effect.fn("RecipeSteps.step")(function* (context, input) {
      const { unitId, phase, index } = input;
      const recipe = yield* recipeOf(input.recipeRevisionId);
      const inputs = yield* inputsOf(unitId);
      const volumes = yield* volumesOf(unitId);
      const values = yield* valuesOf(recipe, inputs);
      const compiled = yield* Effect.fromResult(
        StepCompiler.compile(recipe, phase, index, {
          images: { installer: input.workerImage, runtime: inputs.imageDigest },
          volumes,
          values,
          network: {
            mode: "bridge",
            network: ContainerSpec.networkName(engine.installation, inputs.unit.projectId),
            ipv4Address: inputs.unit.bridgeIp,
          },
          limits: ContainerSpec.liveLimits(inputs.unit.limits),
          unit: unitId,
        }),
      );
      yield* reconciler.ensureNetwork(unitId);
      yield* quietly(
        context,
        unitId,
        volumes,
        Effect.mapError(context.runWorker(compiled.request), ({ message }) =>
          failed(`${compiled.label} failed (${message}). Check the step log.`),
        ),
      );
    }),
  });

  const restartWriters = StepDefinitions.define(specs.restartWriters, {
    run: Effect.fn("RecipeSteps.restartWriters")(function* ({ operationId, stepIdx }) {
      const operation = yield* readDb.read(Journal.readOperation(operationId));
      const steps = Option.match(operation, { onNone: () => [], onSome: (found) => found.steps });
      const stopped = Arr.flatMap(steps, ({ idx, writers }) => (idx < stepIdx ? writers : []));
      const units = Arr.flatMap(stopped, ({ writer, quiesced, resumeTo }) =>
        quiesced === "stopped" && resumeTo === "running" ? [writer] : [],
      );
      const outcomes = yield* reconciler.startAllFor(Arr.dedupe(units), { operationId });
      const refused = Arr.flatMap(Arr.fromIterable(outcomes), ([unit, reason]) =>
        reason === null ? [] : [`${unit} (${reason})`],
      );
      if (refused.length > 0) {
        return yield* failed(`could not start again: ${Arr.join(refused, ", ")}`);
      }
    }),
  });

  const steps: StepDefinitions.HandlerMap<(typeof specs)[keyof typeof specs]> = {
    [RECIPE_STEPS.check]: check,
    [RECIPE_STEPS.stopWriters]: stopWriters,
    [RECIPE_STEPS.wipe]: wipe,
    [RECIPE_STEPS.step]: step,
    [RECIPE_STEPS.restartWriters]: restartWriters,
  };
  /** Starts what a step without a cleanup of its own had stopped. */
  const resumeWriters = (context: StepDefinitions.CleanupContext) =>
    resumeAll(context.operationId, context.writers);
  return { steps, resumeWriters };
});
