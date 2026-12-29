import type { Ids } from "@alloco/contract";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import {
  type WorkerCheckpoint,
  type WorkerResume,
  WorkerRunner,
} from "@alloco/runtime/worker/WorkerRunner.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { ReadDb } from "#store/ReadDb.ts";

import * as Holds from "./Holds.ts";
import * as Journal from "./Journal.ts";
import { recordedText, StepCancelled, StepFailed, StepRefused } from "./OperationErrors.ts";
import type * as Lifecycle from "./OperationLifecycle.ts";
import type { Transitions } from "./OperationRunner.ts";
import type * as StepDefinitions from "./StepDefinitions.ts";

const isStepRefused = Schema.is(StepRefused);
const isStepCancelled = Schema.is(StepCancelled);

/**
 * How a handler ended. An interruption goes through, so that shutdown stops the driver. A defect
 * is the step's failure: the operation would otherwise run on with nobody driving it.
 */
const settled = <E>(tag: string, run: () => Effect.Effect<void, E>) =>
  Effect.suspend(run).pipe(
    Effect.catchCause((cause): Effect.Effect<void, E | StepFailed> => {
      if (Cause.hasInterrupts(cause)) return Effect.interrupt;
      if (!Cause.hasDies(cause)) return Effect.failCause(cause);
      const defects = Cause.prettyErrors(cause).map((error) => error.message);
      return Effect.andThen(
        Effect.logError("step handler died", tag, cause),
        StepFailed.make({ reason: `step ${tag} died: ${Arr.join(defects, "; ")}` }),
      );
    }),
    Effect.result,
  );

const withoutWorker = Struct.omit<Journal.StepCheckpoint, ["worker"]>(["worker"]);

export const within =
  (operationId: Ids.OperationId, stepIdx?: number) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) => {
    const annotations = { operationId, ...(stepIdx !== undefined && { stepIdx: `${stepIdx}` }) };
    return effect.pipe(Effect.annotateLogs(annotations), Effect.annotateSpans(annotations));
  };

/** Runs one step of an operation, stops its worker and cleans up after it. */
export const make = Effect.fnUntraced(function* (
  registry: StepDefinitions.StepRegistry,
  { commitFor, transition }: Transitions,
) {
  const readDb = yield* ReadDb;
  const worker = yield* WorkerRunner;

  const contextOf = Effect.fn("Steps.contextOf")(function* (
    operationId: Ids.OperationId,
    step: Journal.StepRecord,
  ) {
    const stepIdx = step.idx;
    const commit = commitFor(operationId);
    const current = yield* Ref.make(step.checkpoint);

    type Change = (checkpoint: Journal.StepCheckpoint) => Journal.StepCheckpoint;

    const save = Effect.fnUntraced(function* <A>(
      committed: StepDefinitions.Committed<A>,
      change: Change,
    ) {
      const next = yield* Effect.map(Ref.get(current), change);
      yield* Journal.writeCheckpoint(operationId, stepIdx, next);
      const hotUpdates = [Ref.set(current, next), ...(committed.hotUpdates ?? [])];
      return { ...committed, hotUpdates };
    });
    const record = (change: Change) => commit(save({ result: undefined }, change));
    const recordWorker = (recorded: WorkerCheckpoint) =>
      record((checkpoint) => ({ ...checkpoint, worker: recorded }));

    const resumePoint = Effect.gen(function* () {
      const { worker: recorded } = yield* Ref.get(current);
      if (recorded !== undefined) return recorded;
      const found = yield* worker.findContainer(operationId, stepIdx);
      return Option.match(found, {
        onNone: (): WorkerResume => ({ phase: "fresh" }),
        onSome: (containerId): WorkerResume => ({ phase: "created", containerId }),
      });
    });

    const context: StepDefinitions.StepContext = {
      operationId,
      stepIdx,
      attempt: step.attempts,
      holdUnit: Holds.holdUnit(readDb, operationId),
      recordWriterStates: (writers) =>
        commit(
          Effect.as(Journal.writeWriters(operationId, stepIdx, writers), { result: undefined }),
        ),
      runWorker: Effect.fn("Steps.runWorker")(function* (request) {
        const from = yield* resumePoint;
        return yield* worker.resume({ ...request, operationId, stepIdx }, from, {
          onCreated: (containerId) => recordWorker({ phase: "created", containerId }),
          beforeStart: (containerId, deadlineAt) =>
            recordWorker({ phase: "started", containerId, deadlineAt }),
          onExited: ({ containerId, exitCode, logs }) =>
            recordWorker({ phase: "exited", containerId, exitCode, logs }),
          onTimedOut: (timeout) => recordWorker({ phase: "timed_out", ...timeout }),
        });
      }),
      createWorker: Effect.fn("Steps.createWorker")(function* (request) {
        const from = yield* resumePoint;
        if (from.phase !== "fresh") return from.containerId;
        const containerId = yield* worker.create({ ...request, operationId, stepIdx });
        yield* recordWorker({ phase: "created", containerId });
        return containerId;
      }),
      discardWorker: Effect.gen(function* () {
        const found = yield* worker.findContainers(operationId, stepIdx);
        yield* Effect.forEach(found, worker.remove, { concurrency: 1, discard: true });
        const { worker: recorded } = yield* Ref.get(current);
        if (recorded !== undefined) yield* record(withoutWorker);
      }),
      note: (text) =>
        Effect.flatMap(Ref.get(current), (checkpoint) =>
          (checkpoint.note ?? null) === text
            ? Effect.void
            : record(({ note: _earlier, ...rest }) => ({
                ...rest,
                ...(text !== null && { note: text }),
              })),
        ),
      commitStepData: commit,
    };
    const state: StepDefinitions.JournaledState = {
      input: step.checkpoint.input,
      read: Effect.map(Ref.get(current), (checkpoint) =>
        "state" in checkpoint ? Option.some(checkpoint.state) : Option.none(),
      ),
      commit: (body) =>
        commit(
          Effect.flatMap(body, ({ checkpoint, ...committed }) =>
            checkpoint === undefined
              ? Effect.succeed(committed)
              : save(committed, (existing) => ({ ...existing, state: checkpoint })),
          ),
        ),
    };
    return { context, state };
  });

  /** The alerts and the like its steps leave behind as the operation ends `failed`. */
  const leftByFailure = (operation: Journal.OperationRecord, at: number) =>
    Effect.map(
      Effect.forEach(
        operation.steps,
        (step) =>
          registry.steps[step.tag]?.failed?.(
            { operationId: operation.id, at },
            step.checkpoint.input,
          ) ?? Effect.succeed([]),
        { concurrency: 1 },
      ),
      Arr.flatten,
    );

  const stepWorkers = Effect.fnUntraced(function* (
    operationId: Ids.OperationId,
    step: Journal.StepRecord,
  ) {
    const recorded = step.checkpoint.worker?.containerId;
    const labelled = yield* worker.findContainers(operationId, step.idx);
    return Arr.dedupe(recorded === undefined ? labelled : [recorded, ...labelled]);
  });

  const phaseOf = (id: ContainerId) =>
    worker
      .inspectPhase(id)
      .pipe(Effect.catchTags({ WorkerVanished: () => Effect.succeed("exited" as const) }));

  // One step may stop a server for a worker a later step starts.
  const workersStopped = ({ id, steps }: Journal.OperationRecord) =>
    Effect.forEach(steps, (step) => stepWorkers(id, step), { concurrency: 1 }).pipe(
      Effect.flatMap((found) => Effect.forEach(found.flat(), phaseOf, { concurrency: 1 })),
      Effect.map((phases) => phases.every((phase) => phase === "exited")),
      Effect.orElseSucceed(() => false),
    );

  /** Whether the step's cleanup went through. Without a hook, there was nothing to clean up. */
  const cleanup = Effect.fn("OperationRunner.cleanup")(
    function* (
      operationId: Ids.OperationId,
      stepIdx: number,
      reason: StepDefinitions.CleanupReason,
    ) {
      const operation = yield* readDb.read(Journal.getOperation(operationId));
      const step = operation.steps[stepIdx];
      if (step === undefined) return true;
      const { tag, writers } = step;
      const hook =
        registry.steps[tag]?.cleanup ?? (writers.length > 0 ? registry.resumeWriters : undefined);
      if (hook === undefined) return writers.length === 0;
      const stopped = writers.filter((writer) => writer.quiesced === "stopped");
      const defer =
        reason !== "abandon" && stopped.length > 0 && !(yield* workersStopped(operation));
      if (defer) {
        yield* Effect.logWarning(
          "Servers will stay stopped until alloco can confirm the operation's workers have stopped.",
        );
      }
      const context: StepDefinitions.CleanupContext = {
        operationId,
        stepIdx,
        tag,
        reason,
        holdUnit: Holds.holdUnit(readDb, operationId),
        writers: defer ? writers.filter((writer) => writer.quiesced === "paused") : writers,
      };
      const outcome = yield* settled(tag, () => hook(context, step.checkpoint.input));
      if (Result.isFailure(outcome)) {
        yield* Effect.logWarning("operation cleanup failed", outcome.failure.message);
        return false;
      }
      if (writers.length > 0) {
        const left = Journal.writeWriters(operationId, stepIdx, defer ? stopped : []);
        yield* commitFor(operationId)(Effect.as(left, { result: undefined }));
      }
      return true;
    },
    (effect, operationId, stepIdx) => within(operationId, stepIdx)(effect),
  );

  /**
   * Stops and removes any worker the step left behind. A retry forgets the worker, so that it
   * cannot take the old result for its own. An abandon keeps a finished one as the step's output.
   */
  const stopStepWorker = Effect.fn("OperationRunner.stopStepWorker")(
    function* (
      operationId: Ids.OperationId,
      step: Journal.StepRecord,
      reason: "retry" | "abandon",
    ) {
      const found = yield* stepWorkers(operationId, step);
      if (found.length === 0) return;
      for (const id of found) {
        yield* worker.stopAndKill(id);
        const phase = yield* phaseOf(id);
        if (phase === "running")
          return yield* StepFailed.make({ reason: "a worker is still running" });
      }
      yield* Effect.forEach(found, worker.remove, { concurrency: 1, discard: true });
      const phase = step.checkpoint.worker?.phase;
      if (reason === "abandon" && (phase === "exited" || phase === "timed_out")) return;
      const forgotten = withoutWorker(step.checkpoint);
      yield* commitFor(operationId)(
        Effect.as(Journal.writeCheckpoint(operationId, step.idx, forgotten), { result: undefined }),
      );
    },
    (effect, _operationId, _step, reason) =>
      Effect.mapError(effect, (error) =>
        StepFailed.make({ reason: `${reason} could not stop worker: ${error.message}` }),
      ),
  );

  /** A tag this build does not know counts as destructive, so that a person decides. */
  const destructiveStarted = (operation: Journal.OperationRecord) =>
    operation.steps.some(
      (step) =>
        step.attempts > 0 &&
        (registry.steps[step.tag]?.destructive ?? !(step.tag in registry.steps)),
    );

  /**
   * Before anything destructive started, a failure undid itself: the operation cleans up and ends.
   * After, it waits for a person to retry or abandon it.
   */
  const fail = Effect.fn("OperationRunner.fail")(function* (
    operationId: Ids.OperationId,
    stepIdx: number,
    error: StepDefinitions.StepError,
    source: "prepare" | "run",
  ) {
    const signal = (current: Journal.OperationRecord): Lifecycle.Event => {
      if (source === "prepare" || error._tag === "WorkerUnstoppable") return { _tag: "Attention" };
      if (isStepCancelled(error)) return { _tag: "Cancelled" };
      if (isStepRefused(error)) return { _tag: "Refused" };
      return { _tag: "Failed", destructive: destructiveStarted(current) };
    };
    const message = recordedText(error);
    const problem = isStepRefused(error) ? error.problem : undefined;
    const operation = yield* transition(operationId, signal, {
      error: message,
      write: (now, next, current) => {
        const step = current.steps[stepIdx];
        if (next._tag === "ending" && next.failed && step !== undefined) {
          return Journal.markStepFailed(operationId, step, message, now, problem);
        }
        const state = next._tag === "attention" ? "needs_attention" : "cancelled";
        return Journal.setStepState(operationId, stepIdx, state, now);
      },
    });
    if (operation.phase._tag === "attention") yield* cleanup(operationId, stepIdx, "attention");
  });

  const runStep = Effect.fn("OperationRunner.runStep")(
    function* (operationId: Ids.OperationId, attempted: Journal.StepRecord) {
      const { idx, tag } = attempted;
      const handler = registry.steps[tag];
      if (handler === undefined) {
        const unknown = StepFailed.make({ reason: `no handler for step ${tag}` });
        return yield* fail(operationId, idx, unknown, "prepare");
      }
      let step = attempted;
      if (attempted.state === "waiting") {
        if (attempted.attempts > 0) {
          const stopped = yield* Effect.result(stopStepWorker(operationId, attempted, "retry"));
          if (Result.isFailure(stopped)) {
            return yield* fail(operationId, idx, stopped.failure, "prepare");
          }
        }
        const started = yield* transition(
          operationId,
          { _tag: "Started" },
          { write: (now) => Journal.markStepRunning(operationId, idx, now) },
        );
        step = started.steps[idx] ?? attempted;
      }
      const { context, state } = yield* contextOf(operationId, step);
      const outcome = yield* settled(tag, () => handler.run(context, state));
      if (Result.isFailure(outcome)) return yield* fail(operationId, idx, outcome.failure, "run");
      yield* transition(
        operationId,
        { _tag: "Verified" },
        { write: (now) => Journal.setStepState(operationId, idx, "done", now) },
      );
    },
    (effect, operationId, attempted) => within(operationId, attempted.idx)(effect),
  );

  return { stopStepWorker, cleanup, leftByFailure, runStep };
});
