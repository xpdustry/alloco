/**
 * Journaled operation steps for game recipe execution: check the values the run hands its workers,
 * quiesce writers via graceful stop, remove the declared wipe set, run install workers, and restart
 * writers in `Starts after` order.
 *
 * `stopWriters` records prior writer states before stopping so crash recovery and cleanup restore
 * only what was running. Each wipe/install step re-quiesces volumes on start (never trusting an
 * earlier step). Secret variables are decrypted only for the worker and scrubbed from its logs.
 */
import { Ids } from "@alloco/contract";
import { OperationSteps } from "@alloco/contract/pure";
import { type Recipe, variableOf } from "@alloco/contract/recipe-format";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import * as Environment from "#catalog/Environment.ts";
import { recipeAt } from "#catalog/RecipeRevisions.ts";
import { Engine } from "#engine/Engine.ts";
import type { EnvValue } from "#engine/Objects.ts";
import { Host } from "#host/Host.ts";
import { StepFailed } from "#ops/Errors.ts";
import * as Journal from "#ops/Journal.ts";
import * as Steps from "#ops/Steps.ts";
import * as RecipeRunner from "#recipe-core/RecipeRunner.ts";
import * as RecipeCompile from "#recipe-core/Steps.ts";
import { fetchVolume, writersOf } from "#storage/VolumeRows.ts";
import { VolumeWrites } from "#storage/VolumeWrites.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Secrets } from "#store/Secrets.ts";

import * as ContainerSpec from "./ContainerSpec.ts";
import { UnitReconciler } from "./UnitReconciler.ts";
import * as VolumeMounters from "./VolumeMounters.ts";

export const RECIPE_STEPS = OperationSteps.RECIPE;

const RecipePhase = Schema.Literals(["install", "update", "reinstall"]);
export type RecipePhase = typeof RecipePhase.Type;

const WritersInput = Schema.Struct({
  unitId: Ids.UnitId,
  volumeIds: Schema.Array(Ids.VolumeId),
});
const UnitInput = Schema.Struct({ unitId: Ids.UnitId, recipeRevisionId: Ids.RecipeRevisionId });
const StepInput = Schema.Struct({
  unitId: Ids.UnitId,
  recipeRevisionId: Ids.RecipeRevisionId,
  phase: RecipePhase,
  index: Schema.Int,
  workerImage: Schema.String,
});
const RestartInput = Schema.Struct({ unitId: Ids.UnitId });
/** Secret versions handed to a worker so resumed attempts can scrub those values from worker logs. */
const StepState = Schema.Struct({ sealed: Schema.Array(Ids.SecretVersionId) });

const StopState = Schema.Struct({ writers: Schema.Array(Journal.WriterState) });

const failed = (reason: string) => StepFailed.make({ reason });

/** Resolves recipe variables from unit rows, returning opened secrets alongside their version IDs for log scrubbing. */
export const recipeValues = Effect.fn("RecipeSteps.recipeValues")(function* (
  recipe: Recipe,
  rows: ReadonlyArray<Environment.Entry>,
  openedById: ReadonlyMap<Ids.SecretVersionId, Redacted.Redacted<string>>,
) {
  const env = yield* ContainerSpec.requireEnv(rows, openedById);
  const stored = new Map(Record.toEntries(env));
  const given = Record.map(env, (value) =>
    typeof value === "string" ? value : Redacted.value(value.secret),
  );
  const resolved = yield* Effect.fromResult(RecipeCompile.resolveValues(recipe, given, "unset"));
  // Preserve secret status by version even if the recipe itself does not mark the variable secret.
  const values = Record.map(resolved, (value, key): EnvValue => {
    const from = stored.get(key);
    return from === undefined || typeof from === "string" ? value : from;
  });
  const opened = [
    ...Arr.filterMap(Record.values(values), (value) =>
      typeof value === "string" ? Result.failVoid : Result.succeed(value.secret),
    ),
    ...Arr.filter([...openedById.values()], (secret) => Redacted.value(secret) !== ""),
  ];
  return { values, opened };
});

interface Shape {
  readonly steps: Readonly<Record<string, Steps.StepHandler>>;
  /** Fallback cleanup handler that resumes any writers quiesced by recipe steps. */
  readonly resumeWriters: (context: Steps.CleanupContext) => Effect.Effect<void, Steps.StepError>;
}

export class RecipeSteps extends Context.Service<RecipeSteps, Shape>()(
  "alloco/lifecycle/RecipeSteps",
) {}

const make = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const engine = yield* Engine;
  const host = yield* Host;
  const secrets = yield* Secrets;
  const reconciler = yield* UnitReconciler;
  const writes = yield* VolumeWrites;
  const writers = yield* VolumeMounters.make;
  const { runtimeOf, resumeAll } = writers;

  const drained = <A, E, R>(volumes: ReadonlyArray<Ids.VolumeId>, effect: Effect.Effect<A, E, R>) =>
    Arr.reduceRight(Arr.sort(Arr.dedupe(volumes), Str.Order), effect, (inner, volume) =>
      writes.exclusive(volume, inner),
    );

  const recipeOf = (revision: Ids.RecipeRevisionId) => readDb.read(recipeAt(revision));

  const quietly = Effect.fn("RecipeSteps.quietly")(function* <A, E, R>(
    context: Steps.StepContext,
    unitId: Ids.UnitId,
    volumes: ReadonlyArray<{
      readonly volumeId: Ids.VolumeId;
      readonly engineVolume: string;
      readonly root: string;
      readonly readOnly: boolean;
    }>,
    effect: Effect.Effect<A, E, R>,
  ) {
    const ids = Arr.map(volumes, (volume) => volume.volumeId);
    // Its workers mount a read-only volume read-only, so that volume's writers keep running: the
    // operation locked, and was allowed to restart, only the writers of its writable volumes.
    const written = Arr.filter(volumes, (volume) => !volume.readOnly);
    const rows = yield* readDb.read(
      Effect.forEach(written, (volume) => writersOf(volume.volumeId), { concurrency: 1 }),
    );
    return yield* writers.whileQuiet(
      context,
      Arr.map(written, (volume) => ({
        volumeId: volume.volumeId,
        engineVolume: volume.engineVolume,
        directory: volume.root,
      })),
      {
        allowed: [unitId, ...Arr.map(Arr.flatten(rows), (row) => row.unitId)],
        how: "recipe",
        reason: "Stopped while its recipe runs.",
        record: true,
      },
      drained(ids, effect),
    );
  });

  const liveWriters = Effect.fn("RecipeSteps.liveWriters")(function* (
    input: typeof WritersInput.Type,
  ) {
    const writers = yield* readDb.read(
      Effect.forEach(input.volumeIds, (volume) => writersOf(volume), { concurrency: 1 }),
    );
    const units = Arr.dedupe([input.unitId, ...Arr.map(Arr.flatten(writers), (w) => w.unitId)]);
    const states = yield* Effect.forEach(
      units,
      (unit) =>
        Effect.map(runtimeOf(unit), (runtime): Journal.WriterState => ({
          writer: unit,
          quiesced: "stopped",
          resumeTo: runtime.state,
        })),
      { concurrency: 1 },
    );
    return Arr.filter(states, (state) => state.resumeTo === "running");
  });

  const quiesce = Effect.fn("RecipeSteps.quiesce")(function* (
    operationId: Ids.OperationId,
    writer: Journal.WriterState,
  ) {
    const unit = writer.writer;
    const runtime = yield* runtimeOf(unit);
    if (runtime.state !== "running") return;
    yield* reconciler.stopFor(unit, { operationId, reason: "Stopped while its recipe runs." });
  });

  const stopWriters = Steps.define(WritersInput, {
    state: StopState,
    run: Effect.fn("RecipeSteps.stopWriters")(function* (context, input, checkpoint) {
      const saved = yield* checkpoint.read;
      const writers = Option.isSome(saved) ? saved.value.writers : yield* liveWriters(input);
      if (Option.isNone(saved)) {
        // Record prior states before stopping so crash recovery restores them.
        if (writers.length > 0) yield* context.recordWriterStates(writers);
        yield* checkpoint.write({ writers });
      }
      yield* Effect.forEach(writers, (writer) => quiesce(context.operationId, writer), {
        concurrency: 1,
        discard: true,
      });
    }),
    cleanup: (context) => resumeAll(context.operationId, context.writers),
  });

  const volumesOf = Effect.fn("RecipeSteps.volumesOf")(function* (
    recipe: Recipe,
    inputs: ContainerSpec.SpecInputs,
  ) {
    return yield* Effect.forEach(
      recipe.volumes,
      Effect.fnUntraced(function* (volume) {
        const mount = Arr.findFirst(
          inputs.mounts,
          (candidate) => candidate.target === volume.target,
        );
        if (Option.isNone(mount) || mount.value.engineVolume === null) {
          return yield* failed(`recipe volume ${volume.name} is not mounted prepared`);
        }
        const record = yield* readDb.read(fetchVolume(mount.value.volumeId));
        if (record.allocation === null) {
          return yield* failed(`recipe volume ${volume.name} has no allocation`);
        }
        return {
          volumeId: mount.value.volumeId,
          name: volume.name,
          engineVolume: mount.value.engineVolume,
          root: record.allocation.directory,
          readOnly: mount.value.readOnly,
        };
      }),
      { concurrency: 1 },
    );
  });

  const valuesOf = Effect.fn("RecipeSteps.valuesOf")(function* (
    recipe: Recipe,
    inputs: ContainerSpec.SpecInputs,
  ) {
    const rows = Arr.filter(inputs.variables, (row) => variableOf(recipe, row.key) !== undefined);
    const sealed = Arr.map(Environment.secretsOf(rows), (secret) => secret.version);
    const openedById = new Map<Ids.SecretVersionId, Redacted.Redacted<string>>();
    for (const version of sealed) {
      const opened = yield* secrets.decryptVersion(version);
      openedById.set(version, opened);
    }
    return { ...(yield* recipeValues(recipe, rows, openedById)), sealed };
  });

  /** Decrypts secret versions handed to an earlier attempt's still-running worker for log scrubbing. */
  const openEarlier = Effect.fn("RecipeSteps.openEarlier")(function* (
    earlier: ReadonlyArray<Ids.SecretVersionId>,
  ) {
    const opened: Array<Redacted.Redacted<string>> = [];
    for (const version of earlier) {
      const one = yield* secrets.decryptVersion(version).pipe(
        Effect.asSome,
        Effect.catchTags({
          SecretNotFound: () => Effect.succeedNone,
          SecretDecryptError: () => Effect.succeedNone,
        }),
      );
      if (Option.isNone(one)) return Option.none<ReadonlyArray<Redacted.Redacted<string>>>();
      opened.push(one.value);
    }
    return Option.some<ReadonlyArray<Redacted.Redacted<string>>>(opened);
  });

  const loaded = Effect.fn("RecipeSteps.loaded")(function* (
    unitId: Ids.UnitId,
    revision: Ids.RecipeRevisionId,
  ) {
    const recipe = yield* recipeOf(revision);
    const inputs = yield* readDb.read(ContainerSpec.readInputs(unitId, "desired"));
    const volumes = yield* volumesOf(recipe, inputs);
    return { recipe, inputs, volumes };
  });

  /** Resolves and checks the values a run would hand its workers before anything stops or changes. */
  const check = Steps.define(UnitInput, {
    run: Effect.fn("RecipeSteps.check")(function* (_context, input) {
      const recipe = yield* recipeOf(input.recipeRevisionId);
      const inputs = yield* readDb.read(ContainerSpec.readInputs(input.unitId, "desired"));
      yield* valuesOf(recipe, inputs);
    }),
  });

  const step = Steps.define(StepInput, {
    destructive: true,
    state: StepState,
    run: Effect.fn("RecipeSteps.step")(function* (context, input, checkpoint) {
      const { recipe, inputs, volumes } = yield* loaded(input.unitId, input.recipeRevisionId);
      const { values, opened, sealed } = yield* valuesOf(recipe, inputs);
      const recorded = yield* checkpoint.read;
      const saved = Option.isSome(recorded) ? recorded.value.sealed : [];
      const pinned = Arr.dedupe([...saved, ...sealed]);
      // Persist sealed version IDs before launching the worker in case secrets rotate before resume.
      if (Option.isNone(recorded) || pinned.length > saved.length) {
        yield* checkpoint.write({ sealed: pinned });
      }
      const earlier = yield* openEarlier(Arr.filter(saved, (version) => !sealed.includes(version)));
      const compiled = yield* Effect.fromResult(
        RecipeCompile.compile(recipe, input.phase, {
          images: { installer: input.workerImage, runtime: inputs.imageDigest },
          volumes,
          values,
          network: {
            mode: "bridge",
            network: ContainerSpec.networkName(engine.installation, inputs.unit.facts.projectId),
          },
          limits: ContainerSpec.liveLimits(inputs.unit.limits),
          unit: input.unitId,
        }),
      );
      const one = compiled[input.index];
      if (one === undefined) {
        return yield* failed(`${input.phase} has no step ${input.index} in this revision`);
      }
      yield* reconciler.ensureNetwork(input.unitId);
      yield* quietly(
        context,
        input.unitId,
        volumes,
        RecipeRunner.runSteps(
          {
            run: (compiledStep) =>
              context.runWorker({
                ...compiledStep.request,
                redact: [...opened, ...Option.getOrElse(earlier, () => [])],
                withholdLogs: Option.isNone(earlier),
              }),
          },
          [one],
        ),
      );
    }),
  });

  const wipe = Steps.define(UnitInput, {
    destructive: true,
    run: Effect.fn("RecipeSteps.wipe")(function* (context, input) {
      const { recipe, volumes } = yield* loaded(input.unitId, input.recipeRevisionId);
      yield* quietly(
        context,
        input.unitId,
        volumes,
        RecipeRunner.cleanWipeSet(host, volumes, recipe.wipe),
      );
    }),
  });

  const stoppedBy = Effect.fn("RecipeSteps.stoppedBy")(function* (
    context: Steps.StepContext,
    unitId: Ids.UnitId,
  ) {
    const state = yield* VolumeMounters.earlierState(readDb, StopState, {
      operationId: context.operationId,
      beforeIdx: context.stepIdx,
      tag: RECIPE_STEPS.stopWriters,
      key: "unitId",
      resource: unitId,
    });
    const operation = yield* readDb.read(Journal.readOperation(context.operationId));
    const later = Option.match(operation, {
      onNone: () => [],
      onSome: (found) =>
        Arr.flatMap(found.steps, (step) =>
          step.idx < context.stepIdx &&
          (step.tag === RECIPE_STEPS.step || step.tag === RECIPE_STEPS.wipe) &&
          Predicate.hasProperty(step.checkpoint.input, "unitId") &&
          step.checkpoint.input["unitId"] === unitId
            ? step.writers
            : [],
        ),
    });
    return VolumeMounters.mergeWriters(Option.isSome(state) ? state.value.writers : [], later);
  });

  const restartWriters = Steps.define(RestartInput, {
    run: Effect.fn("RecipeSteps.restartWriters")(function* (context, input) {
      const writers = yield* stoppedBy(context, input.unitId);
      const units = Arr.filterMap(writers, (writer) =>
        writer.resumeTo === "running" ? Result.succeed(writer.writer) : Result.failVoid,
      );
      const outcomes = yield* reconciler.startAllFor(units, { operationId: context.operationId });
      const refused = Arr.filter(Arr.fromIterable(outcomes), ([, reason]) => reason !== null);
      if (refused.length > 0) {
        return yield* failed(
          `could not start again: ${Arr.join(
            Arr.map(refused, ([unit, reason]) => `${unit} (${reason})`),
            ", ",
          )}`,
        );
      }
    }),
  });

  return RecipeSteps.of({
    steps: {
      [RECIPE_STEPS.check]: check,
      [RECIPE_STEPS.stopWriters]: stopWriters,
      [RECIPE_STEPS.wipe]: wipe,
      [RECIPE_STEPS.step]: step,
      [RECIPE_STEPS.restartWriters]: restartWriters,
    },
    resumeWriters: (context) => resumeAll(context.operationId, context.writers),
  });
});

export const layer = Layer.effect(RecipeSteps, make);
