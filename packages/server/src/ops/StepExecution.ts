import { Ids } from "@alloco/contract";
import { WorkerRunner } from "@alloco/runtime/worker/WorkerRunner.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import type { CommitFailure } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import type { StoreFailure } from "#store/StoreErrors.ts";

import * as Holds from "./Holds.ts";
import * as Journal from "./Journal.ts";
import {
  recordedText,
  saidBy,
  StepCancelled,
  StepFailed,
  StepRefused,
  UnknownStepTag,
} from "./OperationErrors.ts";
import type * as Lifecycle from "./OperationLifecycle.ts";
import type { OperationTransitions } from "./OperationTransitions.ts";
import * as StepDefinitions from "./StepDefinitions.ts";

const isStepRefused = Schema.is(StepRefused);
const isStepCancelled = Schema.is(StepCancelled);

const interruptsOf = <E>(cause: Cause.Cause<E>): Cause.Cause<never> =>
  Cause.fromReasons(Arr.filter(cause.reasons, Cause.isInterruptReason));

/**
 * Normalizes how a handler or cleanup hook ended. Interruption takes priority over anything else
 * in the cause, so shutdown and cancellation always stop the driver. A defect (die or throw)
 * becomes the step's failure; otherwise the driver would stop with the operation still running
 * and all its locks held.
 */
const settled = <E>(
  tag: string,
  run: () => Effect.Effect<void, E>,
): Effect.Effect<Result.Result<void, E | StepFailed>> =>
  Effect.flatMap(
    Effect.exit(Effect.suspend(run)),
    (exit): Effect.Effect<Result.Result<void, E | StepFailed>> => {
      if (Exit.isSuccess(exit)) return Effect.succeed(Result.succeed(undefined));
      const { cause } = exit;
      if (Cause.hasInterrupts(cause)) return cause.pipe(interruptsOf, Effect.failCause);
      const failure = Cause.findErrorOption(cause);
      if (Option.isSome(failure) && !Cause.hasDies(cause)) {
        return Effect.succeed(Result.fail(failure.value));
      }
      const defects = Arr.map(Cause.prettyErrors(cause), (error) => error.message);
      return Effect.as(
        Effect.logError("step handler died", tag, cause),
        Result.fail(StepFailed.make({ reason: `step ${tag} died: ${Arr.join(defects, "; ")}` })),
      );
    },
  );

const withoutWorker = (checkpoint: Journal.StepCheckpoint): Journal.StepCheckpoint =>
  Struct.omit(checkpoint, ["worker"]);

export const within =
  (operationId: Ids.OperationId, stepIdx?: number) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) => {
    const annotations =
      stepIdx === undefined ? { operationId } : { operationId, stepIdx: String(stepIdx) };
    return effect.pipe(Effect.annotateLogs(annotations), Effect.annotateSpans(annotations));
  };

interface StepExecutionDependencies {
  readonly registry: StepDefinitions.StepRegistry;
  readonly readOrDie: OperationTransitions["readOrDie"];
  readonly commitFor: OperationTransitions["commitFor"];
  readonly transition: OperationTransitions["transition"];
}

export const makeStepExecution = Effect.fnUntraced(function* ({
  registry,
  readOrDie,
  commitFor,
  transition,
}: StepExecutionDependencies) {
  const readDb = yield* ReadDb;
  const worker = yield* WorkerRunner;

  const handlerOf = (tag: string) => Record.get(registry.steps, tag);

  /** What each step's `failed` hook writes as the operation ends `failed`. */
  const leftByFailure = (operation: Journal.OperationRecord, at: number) =>
    Effect.map(
      Effect.forEach(
        operation.steps,
        (step) =>
          Option.match(
            Option.flatMap(handlerOf(step.tag), (handler) => Option.fromNullishOr(handler.failed)),
            {
              onNone: () => Effect.succeed([]),
              onSome: (failed) => failed({ operationId: operation.id, at }, step.checkpoint.input),
            },
          ),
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

  // One step may stop a server for a worker a later step starts.
  const workersStopped = Effect.fnUntraced(
    function* (operation: Journal.OperationRecord) {
      for (const step of operation.steps) {
        const found = yield* stepWorkers(operation.id, step);
        for (const id of found) {
          const phase = yield* worker
            .inspectPhase(id)
            .pipe(Effect.catchTags({ WorkerVanished: () => Effect.succeed("exited" as const) }));
          if (phase !== "exited") return false;
        }
      }
      return true;
    },
    Effect.orElseSucceed(() => false),
  );

  const cleanupStep = Effect.fn("OperationRunner.cleanup")(function* (
    operationId: Ids.OperationId,
    stepIdx: number,
    reason: StepDefinitions.CleanupReason,
  ): Effect.fn.Return<boolean, StoreFailure | CommitFailure> {
    const operation = yield* readDb.read(readOrDie(operationId));
    const step = Arr.findFirst(operation.steps, (candidate) => candidate.idx === stepIdx);
    if (Option.isNone(step)) return true;
    const { tag, writers } = step.value;
    const own = Option.flatMap(handlerOf(tag), (handler) => Option.fromNullishOr(handler.cleanup));
    const hook = Option.isSome(own)
      ? own.value
      : writers.length > 0
        ? registry.resumeWriters
        : undefined;
    if (hook === undefined) {
      if (writers.length > 0) {
        yield* Effect.logWarning(
          "operation cleanup cannot restore recorded writers: no cleanup hook registered",
        );
        return false;
      }
      return true;
    }
    const stopped = Arr.filter(writers, (writer) => writer.quiesced === "stopped");
    const defer = reason !== "abandon" && stopped.length > 0 && !(yield* workersStopped(operation));
    if (defer) {
      yield* Effect.logWarning(
        "Servers will stay stopped until alloco can confirm the operation's workers have stopped.",
      );
    }
    const outcome = yield* settled(tag, () =>
      hook(
        {
          operationId,
          stepIdx,
          tag,
          reason,
          holdUnit: Holds.holdUnit(readDb, operationId),
          writers: defer ? Arr.filter(writers, (writer) => writer.quiesced === "paused") : writers,
        },
        step.value.checkpoint.input,
      ),
    );
    if (Result.isFailure(outcome)) {
      yield* Effect.logWarning("operation cleanup failed", outcome.failure.message);
      return false;
    }
    if (writers.length > 0) {
      yield* commitFor(operationId)(
        Effect.as(Journal.writeWriters(operationId, stepIdx, defer ? stopped : []), {
          result: undefined,
        }),
      );
    }
    return true;
  });

  const cleanup = (
    operationId: Ids.OperationId,
    stepIdx: number,
    reason: StepDefinitions.CleanupReason,
  ) => cleanupStep(operationId, stepIdx, reason).pipe(within(operationId, stepIdx));

  const attention = Effect.fn("OperationRunner.attention")(function* (
    operationId: Ids.OperationId,
    stepIdx: number,
    error: StepDefinitions.StepError,
  ) {
    yield* transition(operationId, { _tag: "Attention" }, (now) =>
      Effect.andThen(
        Journal.setStepState(operationId, stepIdx, "needs_attention", now),
        Journal.setOperationState(operationId, "needs_attention", recordedText(error), now),
      ),
    );
    yield* cleanup(operationId, stepIdx, "attention");
  });

  /**
   * Stops and removes any worker container a step left behind, before its locks are released. A
   * retry clears the worker record so the new attempt never harvests it; an ending keeps the
   * record of a finished worker as the step's output.
   */
  const stopStepWorker = Effect.fn("OperationRunner.stopStepWorker")(function* (
    operationId: Ids.OperationId,
    step: Journal.StepRecord,
    retrying: boolean,
  ) {
    const found = yield* stepWorkers(operationId, step);
    if (found.length === 0) return true;
    for (const containerId of found) {
      yield* worker.stopAndKill(containerId);
      const phase = yield* worker
        .inspectPhase(containerId)
        .pipe(Effect.catchTags({ WorkerVanished: () => Effect.succeed("exited" as const) }));
      if (phase === "running") return false;
    }
    yield* Effect.forEach(found, worker.remove, { concurrency: 1, discard: true });
    const phase = step.checkpoint.worker?.phase;
    if (!retrying && (phase === "exited" || phase === "timed_out")) return true;
    yield* commitFor(operationId)(
      Effect.as(Journal.writeCheckpoint(operationId, step.idx, withoutWorker(step.checkpoint)), {
        result: undefined,
      }),
    );
    return true;
  });

  /** Unknown step tags count as destructive so an older/mismatched build never auto-abandons them. */
  const destructiveStarted = (operation: Journal.OperationRecord) =>
    Arr.some(
      operation.steps,
      (step) =>
        step.attempts > 0 &&
        Option.match(handlerOf(step.tag), {
          onNone: () => true,
          onSome: (handler) => handler.destructive === true,
        }),
    );

  /**
   * Handles a failed step run. A refusal, or any failure before a destructive step has started,
   * changed nothing a person needs to weigh: the step is marked `failed` with the error in one
   * commit, which decides the operation's end. The driver then ends it like an abandon (cleanups
   * run, everything released, state `failed`), and a restart can finish that from the journal
   * alone. Any other failure waits on a person to retry or abandon.
   */
  const fail = Effect.fn("OperationRunner.fail")(function* (
    operationId: Ids.OperationId,
    stepIdx: number,
    error: StepDefinitions.StepError,
  ) {
    const signal = (current: Journal.OperationRecord): Lifecycle.Event => {
      if (isStepCancelled(error)) return { _tag: "Cancelled" };
      if (isStepRefused(error)) return { _tag: "Refused" };
      if (error._tag === "WorkerUnstoppable") return { _tag: "Attention" };
      return { _tag: "Failed", destructive: destructiveStarted(current) };
    };
    const operation = yield* transition(operationId, signal, (now, next) => {
      if (next._tag === "attention") {
        return Effect.andThen(
          Journal.setStepState(operationId, stepIdx, "needs_attention", now),
          Journal.setOperationState(operationId, "needs_attention", recordedText(error), now),
        );
      }
      if (next._tag === "ending" && !next.failed) {
        return Effect.andThen(
          Journal.setStepState(operationId, stepIdx, "cancelled", now),
          Journal.setOperationState(operationId, "running", recordedText(error), now),
        );
      }
      return Journal.markStepFailed(
        operationId,
        stepIdx,
        recordedText(error),
        now,
        isStepRefused(error) ? error.problem : undefined,
      );
    });
    if (operation.state === "needs_attention") yield* cleanup(operationId, stepIdx, "attention");
  });

  /**
   * Starts a retried step from scratch: stops and removes any worker an earlier attempt left
   * (recorded or found by labels), so the new attempt never harvests it.
   */
  const clearEarlierAttempt = Effect.fn("OperationRunner.clearEarlierAttempt")(function* (
    operationId: Ids.OperationId,
    step: Journal.StepRecord,
  ) {
    if (step.state !== "waiting" || step.attempts === 0) return Option.some(step);
    const stopped = yield* Effect.result(stopStepWorker(operationId, step, true));
    if (Result.isFailure(stopped)) {
      yield* attention(
        operationId,
        step.idx,
        StepFailed.make({
          reason: `retry could not remove the earlier worker: ${stopped.failure.message}`,
        }),
      );
      return Option.none();
    }
    if (!stopped.success) {
      yield* attention(
        operationId,
        step.idx,
        StepFailed.make({ reason: "Cannot retry until the previous worker has stopped" }),
      );
      return Option.none();
    }
    const fresh: Journal.StepRecord = { ...step, checkpoint: withoutWorker(step.checkpoint) };
    return Option.some(fresh);
  });

  const holds = (
    handler: StepDefinitions.StepHandler,
    tag: string,
    context: StepDefinitions.StepContext,
    state: StepDefinitions.JournaledState,
  ): Effect.Effect<Result.Result<void, StepDefinitions.StepError>> => {
    const { postcondition } = handler;
    if (postcondition === undefined) return Effect.succeed(Result.succeed(undefined));
    return Effect.map(
      settled(tag, () => postcondition(context, state)),
      Result.mapError((error) => {
        const { reason, rest } = saidBy(error);
        return StepFailed.make({
          reason: `Step ${tag} finished, but its result could not be verified`,
          rest: [reason, ...rest],
        });
      }),
    );
  };

  const runStep = (operationId: Ids.OperationId, attempted: Journal.StepRecord) =>
    runStepWithin(operationId, attempted).pipe(within(operationId, attempted.idx));

  const runStepWithin = Effect.fn("OperationRunner.runStep")(function* (
    operationId: Ids.OperationId,
    attempted: Journal.StepRecord,
  ) {
    const handler = handlerOf(attempted.tag);
    if (Option.isNone(handler)) {
      yield* attention(operationId, attempted.idx, UnknownStepTag.make({ tag: attempted.tag }));
      return false;
    }
    const cleared = yield* clearEarlierAttempt(operationId, attempted);
    if (Option.isNone(cleared)) return false;
    const step = cleared.value;
    if (step.state === "waiting") {
      yield* transition(operationId, { _tag: "Started" }, (now) =>
        Journal.markStepRunning(operationId, step.idx, now),
      );
    }
    const { context, state } = yield* StepDefinitions.makeContext(
      { operationId, commit: commitFor(operationId), worker, readDb },
      step.state === "waiting" ? { ...step, attempts: step.attempts + 1 } : step,
    );
    const ran = yield* settled(step.tag, () => handler.value.run(context, state));
    const outcome = Result.isSuccess(ran)
      ? yield* holds(handler.value, step.tag, context, state)
      : ran;
    if (Result.isSuccess(outcome)) {
      yield* transition(operationId, { _tag: "Verified" }, (now) =>
        Journal.setStepState(operationId, step.idx, "done", now),
      );
      return true;
    }
    yield* fail(operationId, step.idx, outcome.failure);
    return false;
  });

  /**
   * Resets every done step whose postcondition no longer holds back to `waiting`, so the driver
   * runs them again, in order, before any later step.
   */
  const reverify = Effect.fn("OperationRunner.reverify")(function* (
    operation: Journal.OperationRecord,
  ) {
    for (const step of operation.steps) {
      if (step.state !== "done") continue;
      const handler = handlerOf(step.tag);
      if (Option.isNone(handler) || handler.value.postcondition === undefined) continue;
      const { context, state } = yield* StepDefinitions.makeContext(
        { operationId: operation.id, commit: commitFor(operation.id), worker, readDb },
        step,
      );
      const outcome = yield* holds(handler.value, step.tag, context, state).pipe(
        within(operation.id, step.idx),
      );
      if (Result.isSuccess(outcome)) continue;
      yield* Effect.logWarning("a done step no longer holds: running it again", {
        tag: step.tag,
        reason: outcome.failure.message,
      }).pipe(within(operation.id, step.idx));
      yield* transition(operation.id, { _tag: "Invalidated" }, (now) =>
        Journal.setStepState(operation.id, step.idx, "waiting", now),
      );
    }
  });

  return { stopStepWorker, cleanup, leftByFailure, reverify, runStep };
});

export type StepExecution = Effect.Success<ReturnType<typeof makeStepExecution>>;
