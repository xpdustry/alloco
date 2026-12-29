import type { Events, Ids } from "@alloco/contract";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import type { WorkerError, WorkerResult } from "@alloco/runtime/worker/WorkerRunner.ts";
import type { WorkerRequest } from "@alloco/runtime/worker/WorkerSpecs.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import type { CommitFailure, CommitOutcome } from "#store/Commit.ts";
import type { WithoutSqlError } from "#store/StoreErrors.ts";
import type { Tx } from "#store/WriteSql.ts";

import type * as Holds from "./Holds.ts";
import type * as Journal from "./Journal.ts";
import { StepFailed } from "./OperationErrors.ts";

type Codec = Schema.Codec<unknown, unknown>;

export interface StepSpec<Tag extends string, Input extends Codec, State extends Codec> {
  readonly tag: Tag;
  readonly input: Input;
  readonly state: State;
  readonly decodeInput: (raw: unknown) => Effect.Effect<Input["Type"], StepFailed>;
  readonly decodeState: (
    step: Pick<Journal.StepRecord, "checkpoint">,
  ) => Effect.Effect<Option.Option<State["Type"]>, StepFailed>;
}

export const spec = <const T extends string, I extends Codec, C extends Codec>(
  tag: T,
  input: I,
  state: C,
): StepSpec<T, I, C> => {
  const decodeInput = Schema.decodeUnknownEffect(input);
  const decodeState = Schema.decodeUnknownEffect(state);
  return {
    tag,
    input,
    state,
    decodeInput: (raw) =>
      Effect.mapError(decodeInput(raw), ({ message }) =>
        StepFailed.make({ reason: `Invalid step input. ${message}` }),
      ),
    decodeState: ({ checkpoint }) =>
      "state" in checkpoint
        ? decodeState(checkpoint.state).pipe(
            Effect.asSome,
            Effect.mapError(({ message }) =>
              StepFailed.make({ reason: `Cannot read saved step progress. ${message}` }),
            ),
          )
        : Effect.succeedNone,
  };
};

export type Spec = StepSpec<string, Codec, Codec>;

export interface SpecGroups {}

export type AllSpecs = SpecGroups[keyof SpecGroups];

export type Definition<S extends Spec> = S extends Spec
  ? { readonly tag: S["tag"]; readonly input: S["input"]["Type"] }
  : never;

export type StepDefinition = Definition<AllSpecs>;

/** Tagged step error; fails the operation automatically unless a destructive step has started. */
export interface StepError {
  readonly _tag: string;
  readonly message: string;
}

export interface Committed<A, S = never> extends CommitOutcome<A> {
  /** Durable step progress written in the same SQLite transaction as the domain commit. */
  readonly checkpoint?: S | undefined;
  /** Lets go of every lock of the operation in the same commit, and wakes the servers it held. */
  readonly releasesLocks?: boolean | undefined;
}

export type StepBody<A, S, E> = Effect.Effect<Committed<A, S>, E, Tx>;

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
  readonly input: unknown;
  readonly read: Effect.Effect<Option.Option<unknown>>;
  readonly commit: StepCommit<unknown>;
}

export type StepWorkerRequest = Omit<WorkerRequest, "operationId" | "stepIdx" | "lender">;

export type RunWorkerFailure = WorkerError | CommitFailure;

export interface StepContext {
  readonly holdUnit: Holds.HoldUnit;
  readonly operationId: Ids.OperationId;
  readonly stepIdx: number;
  /** 1-based attempt counter; increments on user retry, not on process restart. */
  readonly attempt: number;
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
  /** Creates the worker a later `runWorker` starts, unless this step already has one. */
  readonly createWorker: (
    request: StepWorkerRequest,
  ) => Effect.Effect<ContainerId, RunWorkerFailure>;
  /** Removes the step's worker, running or not, so that the next one starts from nothing. */
  readonly discardWorker: Effect.Effect<void, RunWorkerFailure>;
  /** Shows `text` ahead of the step's worker output, in place of any earlier note; `null` for none. */
  readonly note: (text: string | null) => Effect.Effect<void, CommitFailure>;
  readonly commitStepData: StepCommit;
}

/**
 * Cleanup restores paused writers immediately. Stopped servers wait for worker exit.
 * - `attention`: step moved to `needs_attention`; worker may still be running.
 * - `resume`: boot found a `needs_attention` operation; restore writers only.
 * - `abandon`: operation is terminating and all workers are confirmed gone; safe to discard scratch/staged artifacts.
 */
export type CleanupReason = "attention" | "resume" | "abandon";

export interface CleanupContext {
  readonly holdUnit: Holds.HoldUnit;
  readonly operationId: Ids.OperationId;
  readonly stepIdx: number;
  readonly tag: string;
  readonly reason: CleanupReason;
  readonly writers: ReadonlyArray<Journal.WriterState>;
}

type Cleanup<A> = (context: CleanupContext, input: A) => Effect.Effect<void, StepError>;

/** An operation one of whose steps had this tag, as it ends `failed`. */
export interface Ending {
  readonly operationId: Ids.OperationId;
  readonly at: number;
}

type Failed<A> = (
  ending: Ending,
  input: A,
) => Effect.Effect<ReadonlyArray<Events.EventDraft>, SqlError.SqlError, Tx>;

export interface StepHandler {
  readonly run: (context: StepContext, state: JournaledState) => Effect.Effect<void, StepError>;
  /**
   * Marks steps that mutate data in place so retry and abandon diverge; once a destructive step
   * starts, any subsequent failure moves the operation to `needs_attention` instead of auto-failing.
   */
  readonly destructive?: boolean;
  readonly cleanup?: Cleanup<unknown>;
  /**
   * Writes what the operation's failure leaves behind (an alert), in the commit that ends it
   * `failed`, once for each of its steps with this tag. Never for a cancelled operation.
   */
  readonly failed?: Failed<unknown>;
}

export interface StepRegistry {
  readonly steps: Readonly<Record<string, StepHandler>>;
  /** Fallback writer-restoration hook for steps without their own cleanup or unknown step tags. */
  readonly resumeWriters?: (context: CleanupContext) => Effect.Effect<void, StepError>;
}

type Registered<S extends Spec> = StepHandler & { readonly spec: S };

export type HandlerMap<S extends Spec> = {
  readonly [D in S as D["tag"]]: Registered<D>;
};

export interface ProductionRegistry extends StepRegistry {
  readonly steps: HandlerMap<AllSpecs>;
}

export const combine = <A extends object, B extends object>(
  a: A,
  b: B & Record<Extract<keyof A, keyof B>, never>,
) => ({ ...a, ...b });

const checkpointOf = <I extends Codec, C extends Codec>(
  { state, decodeState }: StepSpec<string, I, C>,
  journaled: JournaledState,
): Checkpoint<C["Type"]> => {
  const encode = Schema.encodeEffect(state);
  const commit = <A, E>(body: StepBody<A, C["Type"], E>) =>
    journaled.commit(
      Effect.gen(function* () {
        const { checkpoint, ...committed } = yield* body;
        if (checkpoint === undefined) return committed;
        const encoded = yield* Effect.mapError(encode(checkpoint), ({ message }) =>
          StepFailed.make({ reason: `Cannot save step progress. ${message}` }),
        );
        return { ...committed, checkpoint: encoded };
      }),
    );
  return {
    read: Effect.flatMap(journaled.read, (saved) =>
      decodeState({
        checkpoint: {
          input: journaled.input,
          ...(Option.isSome(saved) && { state: saved.value }),
        },
      }),
    ),
    write: (checkpoint) => commit(Effect.succeed({ result: undefined, checkpoint })),
    commit,
  };
};

interface Defined<A, S> {
  readonly run: (
    context: StepContext,
    input: A,
    checkpoint: Checkpoint<S>,
  ) => Effect.Effect<void, StepError>;
  readonly destructive?: boolean;
  /** Runs before `cleanup`, and also when the input cannot be read. */
  readonly cleanupContext?: (context: CleanupContext) => Effect.Effect<void, StepError>;
  readonly cleanup?: Cleanup<A>;
  readonly failed?: Failed<A>;
}

export const define = <T extends string, I extends Codec, C extends Codec>(
  descriptor: StepSpec<T, I, C>,
  { run, destructive = false, cleanupContext, cleanup, failed }: Defined<I["Type"], C["Type"]>,
): Registered<StepSpec<T, I, C>> => {
  const { decodeInput } = descriptor;
  return {
    spec: descriptor,
    destructive,
    run: (context, journaled) =>
      Effect.flatMap(decodeInput(journaled.input), (input) =>
        run(context, input, checkpointOf(descriptor, journaled)),
      ),
    ...((cleanup !== undefined || cleanupContext !== undefined) && {
      cleanup: Effect.fnUntraced(function* (context: CleanupContext, raw: unknown) {
        if (cleanupContext !== undefined) yield* cleanupContext(context);
        if (cleanup === undefined) return;
        const input = yield* decodeInput(raw);
        yield* cleanup(context, input);
      }),
    }),
    ...(failed !== undefined && {
      failed: (ending: Ending, raw: unknown) =>
        Effect.matchEffect(decodeInput(raw), {
          onFailure: () => Effect.succeed([]),
          onSuccess: (input) => failed(ending, input),
        }),
    }),
  };
};
