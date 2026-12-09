import type { Events, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { SqlClient, type SqlError } from "effect/sql";

import type { CommitFailure } from "#store/Commit.ts";
import type { WithoutSqlError } from "#store/Errors.ts";
import { WorkerDiskCapReached, WorkerFailed, WorkerTimedOut } from "#worker/Errors.ts";
import type { WorkerRequest } from "#worker/Specs.ts";
import type {
  WorkerCheckpoint,
  WorkerError,
  WorkerHooks,
  WorkerResult,
  WorkerResume,
  WorkerRunner,
} from "#worker/WorkerRunner.ts";

import { StepFailed } from "./Errors.ts";
import * as Journal from "./Journal.ts";

export interface StepDefinition {
  readonly tag: string;
  readonly input: unknown;
}

/** Tagged step error; fails the operation automatically unless a destructive step has started. */
export interface StepError {
  readonly _tag: string;
  readonly message: string;
}

export interface Committed<A, S = never> {
  readonly result: A;
  readonly events?: ReadonlyArray<Events.EventDraft> | undefined;
  /** Durable step progress written in the same SQLite transaction as the domain commit. */
  readonly checkpoint?: S | undefined;
}

export type StepBody<A, S, E> = Effect.Effect<Committed<A, S>, E, SqlClient.SqlClient>;

/** Commits a step's SQL writes through `CommitCoordinator`, retrying with backoff on `StoreFull`. */
export type StepCommit<S = never> = <A, E>(
  body: StepBody<A, S, E>,
) => Effect.Effect<A, WithoutSqlError<E | SqlError.SqlError> | CommitFailure>;

/** Typed per-step progress persisted across restarts. */
export interface Checkpoint<S> {
  /** Reads persisted step progress; fails with `StepFailed` if decoding fails. */
  readonly read: Effect.Effect<Option.Option<S>, StepFailed>;
  readonly write: (state: S) => Effect.Effect<void, StepFailed | CommitFailure>;
  /** Atomically commits domain writes together with the updated checkpoint state. */
  readonly commit: <A, E>(
    body: StepBody<A, S, E>,
  ) => Effect.Effect<A, WithoutSqlError<E | StepFailed | SqlError.SqlError> | CommitFailure>;
}

export interface JournaledState {
  readonly read: Effect.Effect<Option.Option<unknown>>;
  readonly commit: StepCommit<unknown>;
}

export type StepWorkerRequest = Omit<WorkerRequest, "operationId" | "stepIdx" | "lender"> & {
  /** Secrets scrubbed from worker logs, checkpoints, and error messages before journaling or returning. */
  readonly redact?: ReadonlyArray<Redacted.Redacted<string>> | undefined;
  /** Replaces all worker logs with a placeholder when a secret cannot be safely redacted. */
  readonly withholdLogs?: boolean | undefined;
};

const REDACTED = "[REDACTED]";
const WITHHELD = "[logs withheld: a secret this worker ran with can no longer be redacted]";

/** Replaces every occurrence of each non-empty secret, longest first so substrings do not leak. */
const scrubberOf = (secrets: ReadonlyArray<Redacted.Redacted<string>>) => {
  const plain = Arr.sort(
    Arr.filter(Arr.dedupe(Arr.map(secrets, Redacted.value)), (value) => value.length > 0),
    (a: string, b: string) => (a.length === b.length ? 0 : a.length > b.length ? -1 : 1),
  );
  return (text: string) =>
    Arr.reduce(plain, text, (scrubbed, secret) => scrubbed.split(secret).join(REDACTED));
};

export type RunWorkerFailure = WorkerError | CommitFailure;

const isWorkerFailed = Schema.is(WorkerFailed);
const isWorkerTimedOut = Schema.is(WorkerTimedOut);
const isWorkerDiskCapReached = Schema.is(WorkerDiskCapReached);

const scrubFailure = (
  scrub: (text: string) => string,
  error: RunWorkerFailure,
): RunWorkerFailure => {
  if (isWorkerFailed(error)) {
    return WorkerFailed.make({ exitCode: error.exitCode, logs: scrub(error.logs) });
  }
  if (isWorkerTimedOut(error)) {
    return WorkerTimedOut.make({
      containerId: error.containerId,
      deadlineAt: error.deadlineAt,
      durationMs: error.durationMs,
      logs: scrub(error.logs),
    });
  }
  if (isWorkerDiskCapReached(error)) {
    return WorkerDiskCapReached.make({
      exitCode: error.exitCode,
      detail: scrub(error.detail),
      logs: scrub(error.logs),
    });
  }
  return error;
};

export interface StepContext {
  readonly operationId: Ids.OperationId;
  readonly stepIdx: number;
  /** 1-based attempt counter; increments on user retry, not on process restart. */
  readonly attempt: number;
  readonly input: unknown;
  /** Persists quiesced writer states before stopping/pausing them so cleanup can restore them. */
  readonly recordWriterStates: (
    writers: ReadonlyArray<Journal.WriterState>,
  ) => Effect.Effect<void, CommitFailure>;
  /**
   * Runs this step's worker container with checkpointed `created -> started -> exited` transitions
   * and resumes across restarts. A vanished started worker fails with `WorkerVanished` rather than
   * auto-restarting.
   */
  readonly runWorker: (request: StepWorkerRequest) => Effect.Effect<WorkerResult, RunWorkerFailure>;
  readonly commitStepData: StepCommit;
}

/**
 * Cleanup trigger controlling what may be discarded (quiesced writers are always restored):
 * - `attention`: step moved to `needs_attention`; worker may still be running.
 * - `resume`: boot found a `needs_attention` operation; restore writers only.
 * - `abandon`: operation is terminating and all workers are confirmed gone; safe to discard scratch/staged artifacts.
 */
export type CleanupReason = "attention" | "resume" | "abandon";

export interface CleanupContext {
  readonly operationId: Ids.OperationId;
  readonly stepIdx: number;
  readonly tag: string;
  readonly reason: CleanupReason;
  readonly input: unknown;
  readonly writers: ReadonlyArray<Journal.WriterState>;
}

type Cleanup = (context: CleanupContext) => Effect.Effect<void, StepError>;

/** An operation one of whose steps had this tag, as it ends `failed`. */
export interface Ending {
  readonly operationId: Ids.OperationId;
  readonly input: unknown;
  readonly at: number;
}

type Failed = (
  ending: Ending,
) => Effect.Effect<ReadonlyArray<Events.EventDraft>, SqlError.SqlError, SqlClient.SqlClient>;

export interface StepHandler {
  readonly run: (context: StepContext, state: JournaledState) => Effect.Effect<void, StepError>;
  /**
   * Marks steps that mutate data in place so retry and abandon diverge; once a destructive step
   * starts, any subsequent failure moves the operation to `needs_attention` instead of auto-failing.
   */
  readonly destructive?: boolean;
  readonly cleanup?: Cleanup;
  /**
   * Writes what the operation's failure leaves behind (an alert), in the commit that ends it
   * `failed`, once for each of its steps with this tag. Never for a cancelled operation.
   */
  readonly failed?: Failed;
  /**
   * Verifies that the step's effect still holds after completion and before retries/resumes;
   * if it fails, the runner resets the step to `waiting` and re-runs it (so `run` must be idempotent).
   */
  readonly postcondition?: (
    context: StepContext,
    state: JournaledState,
  ) => Effect.Effect<void, StepError>;
}

export interface StepRegistry {
  readonly steps: Readonly<Record<string, StepHandler>>;
  /** Fallback writer-restoration hook for steps without their own cleanup or unknown step tags. */
  readonly resumeWriters?: (context: CleanupContext) => Effect.Effect<void, StepError>;
}

/** Merges step handler maps from all zones; dies on duplicate tag registration. */
export const merge = (
  ...maps: ReadonlyArray<Readonly<Record<string, StepHandler>>>
): Effect.Effect<Readonly<Record<string, StepHandler>>> => {
  const merged: Record<string, StepHandler> = {};
  const twice: Array<string> = [];
  for (const map of maps) {
    for (const [tag, handler] of Object.entries(map)) {
      if (tag in merged) twice.push(tag);
      merged[tag] = handler;
    }
  }
  return twice.length === 0
    ? Effect.succeed(merged)
    : Effect.die(`step tags registered more than once: ${Arr.join(Arr.dedupe(twice), ", ")}`);
};

const storedState = (checkpoint: Journal.StepCheckpoint): Option.Option<unknown> =>
  "state" in checkpoint ? Option.some(checkpoint.state) : Option.none();

const decodeState = <S, SI>(schema: Schema.Codec<S, SI>) => {
  const decode = Schema.decodeUnknownEffect(schema);
  return (stored: Option.Option<unknown>): Effect.Effect<Option.Option<S>, StepFailed> =>
    Option.isNone(stored)
      ? Effect.succeedNone
      : decode(stored.value).pipe(
          Effect.mapBoth({
            onFailure: (error) =>
              StepFailed.make({ reason: `Cannot read saved step progress. ${error.message}` }),
            onSuccess: Option.some,
          }),
        );
};

export const stateOf = <S, SI>(schema: Schema.Codec<S, SI>) => {
  const decode = decodeState(schema);
  return (step: Journal.StepRecord): Effect.Effect<Option.Option<S>, StepFailed> =>
    decode(storedState(step.checkpoint));
};

const checkpointCodec = <S, SI>(schema: Schema.Codec<S, SI>) => {
  const decode = decodeState(schema);
  const encode = Schema.encodeEffect(schema);
  return (journaled: JournaledState): Checkpoint<S> => {
    const commit = <A, E>(body: StepBody<A, S, E>) =>
      journaled.commit(
        Effect.flatMap(
          body,
          ({ checkpoint, ...committed }): Effect.Effect<Committed<A, unknown>, StepFailed> =>
            checkpoint === undefined
              ? Effect.succeed(committed)
              : encode(checkpoint).pipe(
                  Effect.mapBoth({
                    onFailure: (error) =>
                      StepFailed.make({ reason: `Cannot save step progress. ${error.message}` }),
                    onSuccess: (encoded) => ({ ...committed, checkpoint: encoded }),
                  }),
                ),
        ),
      );
    return {
      read: Effect.flatMap(journaled.read, decode),
      write: (state) => commit(Effect.succeed({ result: undefined, checkpoint: state })),
      commit,
    };
  };
};

type DefinedBody<A, S> = (
  context: StepContext,
  input: A,
  checkpoint: Checkpoint<S>,
) => Effect.Effect<void, StepError>;

interface Defined<Body> {
  readonly run: Body;
  readonly destructive?: boolean;
  readonly cleanup?: Cleanup;
  readonly failed?: Failed;
  readonly postcondition?: Body;
}

/** Defines a step handler with schema-validated input and optional checkpoint state; decode errors fail the step with `StepFailed`. */
interface Define {
  <A, I, S, SI>(
    input: Schema.Codec<A, I>,
    handler: Defined<DefinedBody<A, S>> & { readonly state: Schema.Codec<S, SI> },
  ): StepHandler;
  <A, I>(
    input: Schema.Codec<A, I>,
    handler: Defined<(context: StepContext, input: A) => Effect.Effect<void, StepError>>,
  ): StepHandler;
}

export const define: Define = <A, I, S, SI>(
  input: Schema.Codec<A, I>,
  handler: Defined<DefinedBody<A, S>> & { readonly state?: Schema.Codec<S, SI> },
): StepHandler => {
  const decode = Schema.decodeUnknownEffect(input);
  const typedCheckpoint = checkpointCodec(handler.state ?? Schema.Never);
  const decoded = (body: DefinedBody<A, S>) => (context: StepContext, journaled: JournaledState) =>
    decode(context.input).pipe(
      Effect.mapError((error) =>
        StepFailed.make({ reason: `Invalid step input. ${error.message}` }),
      ),
      Effect.flatMap((value) => body(context, value, typedCheckpoint(journaled))),
    );
  const { cleanup, failed, postcondition, destructive } = handler;
  return {
    run: decoded(handler.run),
    ...(destructive === true ? { destructive } : {}),
    ...(cleanup === undefined ? {} : { cleanup }),
    ...(failed === undefined ? {} : { failed }),
    ...(postcondition === undefined ? {} : { postcondition: decoded(postcondition) }),
  };
};

export interface StepEnvironment {
  readonly operationId: Ids.OperationId;
  readonly commit: StepCommit;
  readonly worker: WorkerRunner["Service"];
}

export const makeContext = Effect.fn("Steps.makeContext")(function* (
  environment: StepEnvironment,
  step: Journal.StepRecord,
) {
  const { operationId, commit, worker } = environment;
  const stepIdx = step.idx;
  const current = yield* Ref.make(step.checkpoint);

  const recordWorker = (phase: WorkerCheckpoint) =>
    Effect.flatMap(Ref.get(current), (checkpoint) => {
      const next: Journal.StepCheckpoint = { ...checkpoint, worker: phase };
      return commit(
        Journal.writeCheckpoint(operationId, stepIdx, next).pipe(Effect.as({ result: undefined })),
      ).pipe(Effect.andThen(Ref.set(current, next)));
    });

  const resumePoint = Effect.fn("Steps.resumePoint")(function* (
    recorded: WorkerCheckpoint | undefined,
  ) {
    if (recorded !== undefined) return recorded;
    const found = yield* worker.findContainer(operationId, stepIdx);
    const from: WorkerResume = Option.isSome(found)
      ? { phase: "created", containerId: found.value }
      : { phase: "fresh" };
    return from;
  });

  const runWorker: StepContext["runWorker"] = Effect.fn("Steps.runWorker")(function* (request) {
    const { redact, withholdLogs, ...rest } = request;
    const scrub = withholdLogs === true ? () => WITHHELD : scrubberOf(redact ?? []);
    const hooks: WorkerHooks<RunWorkerFailure, never> = {
      onCreated: (containerId) => recordWorker({ phase: "created", containerId }),
      onStarted: (containerId, deadlineAt) =>
        recordWorker({ phase: "started", containerId, deadlineAt }),
      onExited: (result) =>
        recordWorker({
          phase: "exited",
          containerId: result.containerId,
          exitCode: result.exitCode,
          logs: scrub(result.logs),
        }),
      onTimedOut: (timeout) =>
        recordWorker({ phase: "timed_out", ...timeout, logs: scrub(timeout.logs) }),
    };
    const from = yield* resumePoint((yield* Ref.get(current)).worker);
    return yield* worker.resume({ ...rest, operationId, stepIdx }, from, hooks).pipe(
      Effect.mapBoth({
        onFailure: (error) => scrubFailure(scrub, error),
        onSuccess: (result) => ({ ...result, logs: scrub(result.logs) }),
      }),
    );
  });

  const commitState: StepCommit<unknown> = (body) =>
    Effect.flatMap(Ref.get(current), (existing) => {
      let saved: Journal.StepCheckpoint | undefined = undefined;
      return commit(
        Effect.flatMap(body, ({ checkpoint, ...committed }) => {
          if (checkpoint === undefined) return Effect.succeed(committed);
          const next: Journal.StepCheckpoint = { ...existing, state: checkpoint };
          saved = next;
          return Effect.as(Journal.writeCheckpoint(operationId, stepIdx, next), committed);
        }),
      ).pipe(Effect.tap(() => (saved === undefined ? Effect.void : Ref.set(current, saved))));
    });

  const context: StepContext = {
    operationId,
    stepIdx,
    attempt: step.attempts,
    input: step.checkpoint.input,
    recordWriterStates: (writers) =>
      commit(Effect.as(Journal.writeWriters(operationId, stepIdx, writers), { result: undefined })),
    runWorker,
    commitStepData: commit,
  };
  const state: JournaledState = {
    read: Effect.map(Ref.get(current), storedState),
    commit: commitState,
  };
  return { context, state };
});
