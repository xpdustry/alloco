import type { Ids } from "@alloco/contract";
import {
  type Lifecycle,
  type Readiness,
  RelativePath,
  type Save,
  type WipeEntry,
} from "@alloco/contract/recipe-format";
import type { ActiveRun, ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import { ConsoleNotAttached } from "@alloco/runtime/console/ConsoleErrors.ts";
import type { ConsoleLine } from "@alloco/runtime/console/ConsoleRingBuffer.ts";
import type { Host } from "@alloco/runtime/host/Host.ts";
import type {
  WorkerError,
  WorkerResult,
  WorkerRunner,
} from "@alloco/runtime/worker/WorkerRunner.ts";
import type { WorkerLimits } from "@alloco/runtime/worker/WorkerSpecs.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  RecipeNotReady,
  RecipeSaveFailed,
  RecipeStepFailed,
  RecipeWipeRefused,
} from "./format/RecipeFormatErrors.ts";
import type { CompiledStep } from "./StepCompiler.ts";

export interface StepPort<E, R = never> {
  readonly run: (step: CompiledStep) => Effect.Effect<WorkerResult, E, R>;
}

export interface StepReport {
  readonly label: string;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly logs: string;
}

export const workerPort = (
  runner: WorkerRunner["Service"],
  operationId: Ids.OperationId,
  options: { readonly lender?: WorkerLimits; readonly firstStepIdx?: number } = {},
): StepPort<WorkerError> => ({
  run: (step) =>
    runner.run({
      ...step.request,
      operationId,
      stepIdx: (options.firstStepIdx ?? 0) + step.index,
      lender: options.lender,
    }),
});

interface Failure {
  readonly _tag: string;
  readonly message: string;
}

const logsOf = (error: Failure) =>
  Predicate.hasProperty(error, "logs") && Predicate.isString(error.logs) ? error.logs : "";

export const runSteps = Effect.fn("RecipeRunner.runSteps")(function* <E extends Failure, R>(
  port: StepPort<E, R>,
  steps: ReadonlyArray<CompiledStep>,
  onStep: (report: StepReport) => Effect.Effect<void> = () => Effect.void,
) {
  const reports: Array<StepReport> = [];
  for (const step of steps) {
    yield* Effect.logInfo("recipe step started").pipe(Effect.annotateLogs({ step: step.label }));
    const startedAt = yield* Clock.currentTimeMillis;
    const result = yield* port
      .run(step)
      .pipe(
        Effect.mapError((error) =>
          RecipeStepFailed.make({ step: step.label, reason: error.message, logs: logsOf(error) }),
        ),
      );
    const finishedAt = yield* Clock.currentTimeMillis;
    const report: StepReport = {
      label: step.label,
      exitCode: result.exitCode,
      durationMs: finishedAt - startedAt,
      logs: result.logs,
    };
    yield* Effect.logInfo("recipe step finished").pipe(
      Effect.annotateLogs({ step: step.label, durationMs: report.durationMs }),
    );
    yield* onStep(report);
    reports.push(report);
  }
  return reports;
});

type Broker = ConsoleBroker["Service"];

/** Sends the save command and waits for its done line, `timeoutMs` at most for both. */
export const save = Effect.fn("RecipeRunner.save")(function* (
  broker: Broker,
  unitId: string,
  { command, doneLine, timeoutMs }: Save,
  run: ActiveRun,
  firstSeq = broker.runLines(unitId, run.containerId, run.generation)?.firstSeq,
) {
  const failed = (reason: string) => RecipeSaveFailed.make({ unitId, reason });
  let uncertain: string | undefined;
  const before = Effect.gen(function* () {
    if (firstSeq !== undefined) {
      const previous = yield* Effect.result(
        broker.lastMatching(unitId, firstSeq, (line) =>
          line.stream === "stdin" ? line.text === command : line.text.includes(doneLine),
        ),
      );
      if (Result.isFailure(previous)) uncertain = "could not read earlier saves from the console";
      else if (previous.success?.stream === "stdin")
        uncertain = "the confirmation could be for an earlier save";
    }
    return () => Effect.void;
  });
  const saving = Effect.flatMap(broker.write(unitId, command, before, run), (sent) =>
    broker.waitForLine(unitId, doneLine, { timeoutMs, afterSeq: sent }),
  );
  yield* saving.pipe(
    Effect.mapError((error) => failed(error.message)),
    Effect.timeoutOrElse({
      duration: Duration.millis(timeoutMs),
      orElse: () =>
        Effect.fail(
          failed(
            `it did not print "${doneLine}" within ${Duration.format(Duration.millis(timeoutMs))}`,
          ),
        ),
    }),
  );
  const active = yield* broker.active(unitId);
  if (
    Option.isNone(active) ||
    active.value.containerId !== run.containerId ||
    active.value.generation !== run.generation
  )
    return yield* failed("the server changed runs while saving");
  if (uncertain !== undefined) return yield* failed(uncertain);
});

/** Reports a failed save once the server has received its stop commands. */
export const saveAndStop = Effect.fn("RecipeRunner.saveAndStop")(function* (
  broker: Broker,
  unitId: string,
  lifecycle: Lifecycle,
  expected?: ActiveRun,
) {
  const active = yield* broker.active(unitId);
  const run = expected ?? Option.getOrUndefined(active);
  if (run === undefined) return yield* ConsoleNotAttached.make({ unitId });
  const result =
    lifecycle.save === undefined
      ? undefined
      : yield* Effect.result(save(broker, unitId, lifecycle.save, run));
  for (const command of lifecycle.stop) yield* broker.write(unitId, command, undefined, run);
  if (result !== undefined && Result.isFailure(result)) return yield* result.failure;
  return { saved: lifecycle.save !== undefined };
});

export interface ReadinessOptions {
  /** Ignore console lines at or before this `seq`. */
  readonly afterSeq?: number | undefined;
  /** Resolves with the exit code if the container exits before becoming ready. */
  readonly exited?: Effect.Effect<number, Failure> | undefined;
}

// What the node's start settings give a console check without its own wait, here five minutes.
const DEFAULT_CONSOLE_TIMEOUT_SECONDS = 300;

/** The console line a recipe's readiness waits for; other checks are not watched here. */
const consoleLineOf = (readiness: Readiness) => {
  if (!("type" in readiness)) {
    const { doneLine, timeoutMs } = readiness;
    return doneLine === undefined ? undefined : { doneLine, timeoutMs };
  }
  if (readiness.type !== "console") return undefined;
  const timeoutSeconds = readiness.timeoutSeconds ?? DEFAULT_CONSOLE_TIMEOUT_SECONDS;
  return { doneLine: readiness.doneLine, timeoutMs: timeoutSeconds * 1000 };
};

export const awaitReadiness = Effect.fn("RecipeRunner.awaitReadiness")(function* (
  broker: Broker,
  unitId: string,
  readiness: Readiness,
  options: ReadinessOptions = {},
) {
  const wanted = consoleLineOf(readiness);
  if (wanted === undefined) return Option.none<ConsoleLine>();
  const wait = broker
    .waitForLine(unitId, wanted.doneLine, {
      timeoutMs: wanted.timeoutMs,
      afterSeq: options.afterSeq,
    })
    .pipe(Effect.mapError((error) => RecipeNotReady.make({ unitId, reason: error.message })));
  const exited = options.exited;
  const line =
    exited === undefined
      ? yield* wait
      : yield* Effect.raceFirst(
          wait,
          exited.pipe(
            Effect.mapError((error) => RecipeNotReady.make({ unitId, reason: error.message })),
            Effect.flatMap((code) =>
              RecipeNotReady.make({ unitId, reason: `exited with code ${code} before ready` }),
            ),
          ),
        );
  return Option.some(line);
});

export interface HostVolume {
  readonly name: string;
  readonly root: string;
  readonly readOnly?: boolean | undefined;
}

interface WipeReport {
  readonly volume: string;
  readonly path: string;
  readonly outcome: "removed" | "missing";
}

const isRelativePath = Schema.is(RelativePath);

/** Removes the recipe's declared wipe paths inside writable volumes via pinned host roots, refusing symlinks. */
export const cleanWipeSet = Effect.fn("RecipeRunner.cleanWipeSet")(function* (
  host: Host["Service"],
  volumes: ReadonlyArray<HostVolume>,
  wipe: ReadonlyArray<WipeEntry>,
) {
  const refuse = (entry: WipeEntry, reason: string) =>
    RecipeWipeRefused.make({ volume: entry.volume, path: entry.path, reason });
  const reports: Array<WipeReport> = [];
  for (const entry of wipe) {
    const volume = Arr.findFirst(volumes, (candidate) => candidate.name === entry.volume);
    if (Option.isNone(volume)) return yield* refuse(entry, "not a declared volume");
    if (volume.value.readOnly === true) return yield* refuse(entry, "mounted read-only");
    if (!isRelativePath(entry.path)) return yield* refuse(entry, "not a path inside the volume");
    const root = volume.value.root;
    const failed = (error: Failure) =>
      refuse(entry, error._tag === "SymlinkRefused" ? "a symlink is on the way" : error.message);
    const outcome = yield* host.removeTreeAt(root, entry.path).pipe(Effect.mapError(failed));
    if (outcome !== "missing") yield* host.invalidateDiskUsageCache(root);
    if (outcome === "kept") return yield* refuse(entry, "something wrote into it while it went");
    reports.push({ volume: entry.volume, path: entry.path, outcome });
  }
  return reports;
});
