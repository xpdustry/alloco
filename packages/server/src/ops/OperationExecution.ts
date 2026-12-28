import { type Events, Ids, OperationSteps, Printable } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as DriveSlot from "@alloco/core/machines/DriveSlot.ts";
import type * as Machine from "@alloco/core/machines/Machine.ts";
import * as Metrics from "@alloco/core/observability/Metrics.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { WorkerRunner } from "@alloco/runtime/worker/WorkerRunner.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { type CommitBody, type CommitFailure, CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { NotFound, type StoreFailure, StoreFull } from "#store/StoreErrors.ts";
import type { Tx } from "#store/WriteSql.ts";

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
import * as Lifecycle from "./OperationLifecycle.ts";
import { Operation, next } from "./OperationLifecycle.ts";
import * as StepDefinitions from "./StepDefinitions.ts";

/** Retry backoff while the disk is full: 200 ms, doubling, capped at 30 s. */
const storageBackoff = Schedule.exponential("200 millis").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

const captured = Schema.is(
  Schema.Struct({
    tag: Schema.Literal(OperationSteps.BACKUP.copy),
    state: Schema.Literal("running"),
    checkpoint: Schema.Struct({ state: Schema.Struct({ phase: Schema.Literal("copied") }) }),
  }),
);

export const releaseRequest = (kind: string, step: Option.Option<Journal.StepRecord>) =>
  ({
    _tag: "ReleaseLocks",
    standalone: kind === "volume.backup",
    copied: Option.exists(step, captured),
  }) as const;

const isStoreFull = Schema.is(StoreFull);
const isStepRefused = Schema.is(StepRefused);
const isStepCancelled = Schema.is(StepCancelled);
const isSafety = Schema.is(
  Schema.Struct({ kind: Schema.Literal("safety"), backupId: Ids.BackupId }),
);

export const notFound = (operationId: Ids.OperationId) => () =>
  NotFound.make({ resource: operationId });

const failureOf = (operation: Journal.OperationRecord): Option.Option<string> =>
  Option.map(
    Arr.findFirst(operation.steps, (step) => step.state === "failed"),
    (step) => step.checkpoint.failure ?? operation.error ?? "the step failed",
  );

const logStopped = (operation: Journal.OperationRecord) =>
  operation.state === "failed" || operation.state === "needs_attention"
    ? Effect.logWarning(`operation.${operation.state}`).pipe(
        Effect.annotateLogs({
          operationId: operation.id,
          kind: operation.kind,
          error: operation.error ?? "",
        }),
      )
    : Effect.void;

const ENDS: Readonly<Record<Events.OperationState, Metrics.OperationEnd | null>> = {
  running: null,
  needs_attention: null,
  done: "succeeded",
  failed: "failed",
  cancelled: "cancelled",
};

const countEnded = (operation: Journal.OperationRecord) => {
  const state = ENDS[operation.state];
  return state === null || operation.finishedAt === null
    ? Effect.void
    : Metrics.operationEnded({
        kind: operation.kind,
        state,
        durationMs: Math.max(0, operation.finishedAt - operation.createdAt),
      });
};

const interruptsOf = <E>(cause: Cause.Cause<E>): Cause.Cause<never> =>
  Cause.fromReasons(Arr.filter(cause.reasons, Cause.isInterruptReason));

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

export const makeOperationExecution = Effect.fnUntraced(function* (
  registry: StepDefinitions.StepRegistry,
) {
  const commits = yield* CommitCoordinator;
  const readDb = yield* ReadDb;
  const worker = yield* WorkerRunner;

  const holdChanged = yield* PubSub.unbounded<Ids.UnitId>();
  const move = DriveSlot.make<Ids.OperationId>();
  const fibers = yield* FiberMap.make<Ids.OperationId>();

  const commit = <A, E>(body: CommitBody<A, E>) =>
    commits.commit<A, E>(body).pipe(Loops.retry({ while: isStoreFull, schedule: storageBackoff }));

  const readOrDie = (operationId: Ids.OperationId) =>
    Effect.flatMap(Journal.readOperation(operationId), (found) =>
      Option.isSome(found)
        ? Effect.succeed(found.value)
        : Effect.die(`operation ${operationId} vanished from the journal`),
    );

  const announced = Effect.fn("OperationRunner.announced")(function* (
    operationId: Ids.OperationId,
    now: number,
  ) {
    const operation = yield* readOrDie(operationId);
    return { result: operation, events: [Journal.changedEvent(operation, now)] };
  });

  const announceHolds = (units: ReadonlyArray<Ids.UnitId>) =>
    units.length === 0 ? Effect.void : Effect.asVoid(PubSub.publishAll(holdChanged, units));

  const notifyHeld = (operationId: Ids.OperationId) =>
    Effect.map(Holds.unitsOf(operationId), (units) => ({
      woken: announceHolds(units),
      events: [],
    }));

  const releaseLocks = Effect.fnUntraced(function* (operationId: Ids.OperationId, now: number) {
    const { units, events } = yield* Holds.release(operationId, now);
    return { woken: announceHolds(units), events };
  });

  const commitFor =
    (operationId: Ids.OperationId): StepDefinitions.StepCommit =>
    (body) =>
      commit(
        Effect.gen(function* () {
          const { releasesLocks, ...committed } = yield* body;
          if (releasesLocks !== true) return committed;
          const now = yield* Clock.currentTimeMillis;
          const operation = yield* readOrDie(operationId);
          const move = yield* Lifecycle.plan(
            operation,
            releaseRequest(operation.kind, Journal.currentStep(operation)),
          );
          if (move._tag === "Stayed") return yield* Effect.die(move.reason);
          yield* Journal.enter(operation, move, now);
          const { woken, events } = yield* releaseLocks(operationId, now);
          return {
            ...committed,
            events: [...(committed.events ?? []), ...events],
            hotUpdates: [...(committed.hotUpdates ?? []), woken],
          };
        }),
      );

  const transition = <E = never>(
    operationId: Ids.OperationId,
    event: Lifecycle.Event | ((current: Journal.OperationRecord) => Lifecycle.Event),
    options: {
      readonly error?: string | null;
      readonly write?: (
        now: number,
        next: Lifecycle.State,
      ) => Effect.Effect<ReadonlyArray<Events.EventDraft> | void, E, Tx>;
    } = {},
  ) =>
    commit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const current = yield* readOrDie(operationId);
        const signal = typeof event === "function" ? event(current) : event;
        const move = yield* Lifecycle.plan(current, signal);
        if (move._tag === "Stayed") {
          if (signal._tag === "Resume") return { result: current, events: [] };
          return yield* Effect.die(move.reason);
        }
        yield* Journal.enter(current, move, now, options.error);
        const written = yield* options.write?.(now, move.next) ?? Effect.void;
        const done = yield* announced(operationId, now);
        const released =
          done.result.finishedAt === null
            ? yield* notifyHeld(operationId)
            : yield* releaseLocks(operationId, now);
        return {
          ...done,
          events: [...(written ?? []), ...done.events, ...released.events],
          hotUpdates: [released.woken],
        };
      }),
    ).pipe(Effect.tap(logStopped), Effect.tap(countEnded));

  const handlerOf = (tag: string) => Record.get(registry.steps, tag);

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

  const phaseOf = (id: ContainerId) =>
    worker
      .inspectPhase(id)
      .pipe(Effect.catchTags({ WorkerVanished: () => Effect.succeed("exited" as const) }));

  const workersStopped = Effect.fnUntraced(
    function* (operation: Journal.OperationRecord) {
      for (const step of operation.steps) {
        const found = yield* stepWorkers(operation.id, step);
        for (const id of found) {
          if ((yield* phaseOf(id)) !== "exited") return false;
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

  const stopStepWorker = Effect.fn("OperationRunner.stopStepWorker")(
    function* (
      operationId: Ids.OperationId,
      step: Journal.StepRecord,
      reason: "retry" | "abandon",
    ) {
      const found = yield* stepWorkers(operationId, step);
      if (found.length === 0) return;
      for (const containerId of found) {
        yield* worker.stopAndKill(containerId);
        if ((yield* phaseOf(containerId)) === "running") {
          return yield* StepFailed.make({
            reason:
              reason === "retry"
                ? "Cannot retry until the previous worker has stopped"
                : "abandon could not confirm worker exit",
          });
        }
      }
      yield* Effect.forEach(found, worker.remove, { concurrency: 1, discard: true });
      const phase = step.checkpoint.worker?.phase;
      if (reason === "abandon" && (phase === "exited" || phase === "timed_out")) return;
      yield* commitFor(operationId)(
        Effect.as(Journal.writeCheckpoint(operationId, step.idx, withoutWorker(step.checkpoint)), {
          result: undefined,
        }),
      );
    },
    (effect, _operationId, _step, reason) =>
      Effect.mapError(effect, (error) =>
        error._tag === "StepFailed"
          ? error
          : StepFailed.make({
              reason:
                reason === "retry"
                  ? `retry could not remove the earlier worker: ${error.message}`
                  : `abandon could not stop worker: ${error.message}`,
            }),
      ),
  );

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
    const operation = yield* transition(operationId, signal, {
      error: message,
      write: (now, next) => {
        if (next._tag === "attention")
          return Journal.setStepState(operationId, stepIdx, "needs_attention", now);
        if (next._tag === "ending" && !next.failed)
          return Journal.setStepState(operationId, stepIdx, "cancelled", now);
        return Journal.markStepFailed(
          operationId,
          stepIdx,
          message,
          now,
          isStepRefused(error) ? error.problem : undefined,
        );
      },
    });
    if (operation.phase._tag === "attention") yield* cleanup(operationId, stepIdx, "attention");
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

  const runStepWithin = Effect.fn("OperationRunner.runStep")(function* (
    operationId: Ids.OperationId,
    attempted: Journal.StepRecord,
  ) {
    const handler = handlerOf(attempted.tag);
    if (Option.isNone(handler)) {
      const error = UnknownStepTag.make({ tag: attempted.tag });
      yield* fail(operationId, attempted.idx, error, "prepare");
      return false;
    }
    let step = attempted;
    if (attempted.state === "waiting") {
      const retrying = attempted.attempts > 0;
      if (retrying) {
        const stopped = yield* Effect.result(stopStepWorker(operationId, attempted, "retry"));
        if (Result.isFailure(stopped)) {
          yield* fail(operationId, attempted.idx, stopped.failure, "prepare");
          return false;
        }
      }
      yield* transition(
        operationId,
        { _tag: "Started" },
        { write: (now) => Journal.markStepRunning(operationId, attempted.idx, now) },
      );
      step = {
        ...attempted,
        attempts: attempted.attempts + 1,
        checkpoint: retrying ? withoutWorker(attempted.checkpoint) : attempted.checkpoint,
      };
    }
    const { context, state } = yield* StepDefinitions.makeContext(
      { operationId, commit: commitFor(operationId), worker, readDb },
      step,
    );
    const ran = yield* settled(step.tag, () => handler.value.run(context, state));
    const outcome = Result.isSuccess(ran)
      ? yield* holds(handler.value, step.tag, context, state)
      : ran;
    if (Result.isSuccess(outcome)) {
      yield* transition(
        operationId,
        { _tag: "Verified" },
        { write: (now) => Journal.setStepState(operationId, step.idx, "done", now) },
      );
      return true;
    }
    yield* fail(operationId, step.idx, outcome.failure, "run");
    return false;
  });

  const runStep = (operationId: Ids.OperationId, attempted: Journal.StepRecord) =>
    runStepWithin(operationId, attempted).pipe(within(operationId, attempted.idx));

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
      yield* transition(
        operation.id,
        { _tag: "Invalidated" },
        { write: (now) => Journal.setStepState(operation.id, step.idx, "waiting", now) },
      );
    }
  });

  const failAbandon = (operation: Journal.OperationRecord, reason: string) => {
    const failure = Option.getOrUndefined(failureOf(operation));
    const why = Printable.line(reason);
    const error = failure === undefined ? why : `${failure}\n${why}`;
    return transition(operation.id, { _tag: "Blocked" }, { error });
  };

  const finish = Effect.fn("OperationRunner.finish")(function* (
    operation: Journal.OperationRecord,
  ) {
    const id = operation.id;
    const failure = Option.getOrUndefined(failureOf(operation));
    const copies = Arr.flatMap(operation.steps, ({ tag, state, checkpoint: { input } }) =>
      tag === OperationSteps.BACKUP.store && state === "done" && isSafety(input)
        ? [input.backupId]
        : [],
    );
    const error = failure ?? operation.error;
    const message =
      copies.length > 0 && operation.kind.startsWith("unit.")
        ? `${error ?? ""}\nSafety backups: ${Arr.join(copies, ", ")}.`.trim()
        : error;
    yield* transition(id, (current) => ({ _tag: "Cleaned", vacant: current.steps.length === 0 }), {
      error: message,
      write: (now, next) => (next._tag === "failed" ? leftByFailure(operation, now) : Effect.void),
    });
  });

  const stopWorkers = Effect.fn("OperationRunner.stopWorkers")(function* (
    operation: Journal.OperationRecord,
    action: Extract<ReturnType<typeof next>, { _tag: "StopWorkers" }>,
  ) {
    const operationId = operation.id;
    for (const step of action.steps) {
      const stopped = yield* Effect.result(stopStepWorker(operationId, step, "abandon"));
      if (Result.isFailure(stopped)) {
        yield* failAbandon(operation, stopped.failure.message);
        return false;
      }
    }
    if (action.cancel.length > 0) {
      yield* transition(
        operationId,
        { _tag: "WorkersStopped" },
        {
          write: (now) =>
            Effect.forEach(
              action.cancel,
              (step) => Journal.setStepState(operationId, step.idx, "cancelled", now),
              { concurrency: 1, discard: true },
            ),
        },
      );
    }
    return true;
  });

  const drive = Effect.fn("OperationRunner.drive")(function* (operationId: Ids.OperationId) {
    let progress: Machine.Progress = "fresh";
    // oxlint-disable-next-line alloco/no-span-around-loop -- a pass per step of one operation, which ends: this span is that operation's trace.
    while (true) {
      const found = yield* readDb.read(Journal.readOperation(operationId));
      if (Option.isNone(found)) return;
      const operation = found.value;
      const action = next(operation, progress);
      switch (action._tag) {
        case "Wait":
          return;
        case "StopWorkers": {
          const stopped = yield* stopWorkers(operation, action);
          if (!stopped) return;
          progress = "stopped";
          continue;
        }
        case "Cleanup": {
          for (const step of action.steps) {
            const cleaned = yield* cleanup(operationId, step.idx, "abandon");
            if (!cleaned) {
              yield* failAbandon(operation, `abandon cleanup failed for step ${step.tag}`);
              return;
            }
          }
          progress = "cleaned";
          continue;
        }
        case "Finish":
          return yield* finish(operation);
        case "Verify":
          yield* reverify(operation);
          progress = "verified";
          continue;
        case "RunStep":
          progress = (yield* runStep(operationId, action.step)) ? "verified" : "fresh";
          continue;
        case "Complete":
          yield* transition(operationId, (current) => ({
            _tag: "Completed",
            verified: Option.isNone(Journal.currentStep(current)),
          }));
          return;
      }
    }
  });

  const claimDrive = (id: Ids.OperationId) =>
    Effect.sync(() => {
      const token = Symbol(id);
      return move(id, "Claim", token) ? token : undefined;
    });

  const settleDrive = (id: Ids.OperationId, token: symbol) =>
    Effect.sync(() => (move(id, "Settle", token) ? "loop" : "exit"));

  const clearDrive = (id: Ids.OperationId, token: symbol) =>
    Effect.sync(() => {
      move(id, "Interrupt", token);
    });

  const stopShort = (operationId: Ids.OperationId) =>
    Effect.fn("OperationRunner.stopShort")(
      function* (cause: Cause.Cause<Effect.Error<ReturnType<typeof drive>>>) {
        yield* Effect.logError("operation driver failed", cause);
        const operation = yield* readDb.read(readOrDie(operationId));
        const mode = Operation.modes[operation.phase._tag];
        if (mode === "wait") return;
        const reason = Arr.join(
          Arr.map(Cause.prettyErrors(cause), (error) => error.message),
          "; ",
        );
        const error = Printable.line(`the operation's driver failed: ${reason}`);
        if (mode === "unwind") {
          yield* failAbandon(operation, error);
          return;
        }
        const step = Journal.currentStep(operation);
        if (Option.isNone(step)) return;
        yield* transition(
          operationId,
          { _tag: "Attention" },
          {
            error,
            write: (now) =>
              Journal.setStepState(operationId, step.value.idx, "needs_attention", now),
          },
        );
      },
      Effect.catchCause((cause) =>
        Effect.logError("operation left running for the next resume", cause),
      ),
    );

  const driveLoop = Effect.fnUntraced(function* (operationId: Ids.OperationId, token: symbol) {
    let keepGoing = true;
    while (keepGoing) {
      yield* drive(operationId).pipe(
        Effect.catchCauseIf((cause) => !Cause.hasInterrupts(cause), stopShort(operationId)),
      );
      keepGoing = (yield* settleDrive(operationId, token)) === "loop";
    }
  });

  const fork = (operationId: Ids.OperationId) =>
    Effect.flatMap(claimDrive(operationId), (token) =>
      token === undefined
        ? Effect.void
        : driveLoop(operationId, token).pipe(
            Effect.onInterrupt(() => clearDrive(operationId, token)),
            within(operationId),
            Background.run(fibers, operationId, { trace: "OperationRunner.driveLoop" }),
          ),
    );

  return {
    readOrDie,
    transition,
    announced,
    announceHolds,
    holdChanged,
    cleanup,
    fork,
    fibers,
    claimDrive,
    settleDrive,
    driveLoop,
    clearDrive,
  };
});

export type OperationExecution = Effect.Success<ReturnType<typeof makeOperationExecution>>;
