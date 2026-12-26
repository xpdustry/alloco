import type { Events, Ids } from "@alloco/contract";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import type {
  WorkerCheckpoint,
  WorkerError,
  WorkerHooks,
  WorkerResult,
  WorkerResume,
  WorkerRunner,
} from "@alloco/runtime/worker/WorkerRunner.ts";
import type { WorkerRequest } from "@alloco/runtime/worker/WorkerSpecs.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import type { CommitFailure } from "#store/Commit.ts";
import type { ReadDb } from "#store/ReadDb.ts";
import type { WithoutSqlError } from "#store/StoreErrors.ts";
import type { Tx } from "#store/WriteSql.ts";

import * as Holds from "./Holds.ts";
import * as Journal from "./Journal.ts";
import { StepFailed } from "./OperationErrors.ts";

type Codec = Schema.Codec<unknown, unknown>;

export interface StepSpec<Tag extends string, Input extends Codec, State extends Codec> {
  readonly tag: Tag;
  readonly input: Input;
  readonly state: State;
  readonly decodeInput: (raw: unknown) => Effect.Effect<Input["Type"], StepFailed>;
  readonly decodeState: (
    step: Journal.StepRecord,
  ) => Effect.Effect<Option.Option<State["Type"]>, StepFailed>;
}

export const spec = <const T extends string, I extends Codec, C extends Codec>(
  tag: T,
  input: I,
  state: C,
): StepSpec<T, I, C> => {
  const decode = Schema.decodeUnknownEffect(input);
  const decodeInput = (raw: unknown) =>
    decode(raw).pipe(
      Effect.mapError((error) =>
        StepFailed.make({ reason: `Invalid step input. ${error.message}` }),
      ),
    );
  const decodeState = stateOf(state);
  return { tag, input, state, decodeInput, decodeState };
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

export interface Committed<A, S = never> {
  readonly result: A;
  readonly events?: ReadonlyArray<Events.EventDraft> | undefined;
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
 * Cleanup trigger controlling what may be discarded (quiesced writers are always restored):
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

const stateOf = <S, SI>(schema: Schema.Codec<S, SI>) => {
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

interface Defined<A, S> {
  readonly run: DefinedBody<A, S>;
  readonly destructive?: boolean;
  readonly cleanupContext?: (context: CleanupContext) => Effect.Effect<void, StepError>;
  readonly cleanup?: Cleanup<A>;
  readonly failed?: Failed<A>;
  readonly postcondition?: DefinedBody<A, S>;
}

export const define = <T extends string, I extends Codec, C extends Codec>(
  descriptor: StepSpec<T, I, C>,
  handler: Defined<I["Type"], C["Type"]>,
): Registered<StepSpec<T, I, C>> => {
  const decode = Schema.decodeUnknownEffect(descriptor.input);
  const inputOf = (raw: unknown) =>
    decode(raw).pipe(
      Effect.mapError((error) =>
        StepFailed.make({ reason: `Invalid step input. ${error.message}` }),
      ),
    );
  const typedCheckpoint = checkpointCodec<C["Type"], C["Encoded"]>(descriptor.state);
  const decoded =
    (body: DefinedBody<I["Type"], C["Type"]>) =>
    (context: StepContext, journaled: JournaledState) =>
      Effect.flatMap(inputOf(journaled.input), (input) =>
        body(context, input, typedCheckpoint(journaled)),
      );
  const { cleanupContext, cleanup, failed, postcondition, destructive } = handler;
  const clean: Cleanup<unknown> = (context, raw) => {
    const restored = cleanupContext?.(context) ?? Effect.void;
    return cleanup === undefined
      ? restored
      : Effect.andThen(
          restored,
          Effect.flatMap(inputOf(raw), (input) => cleanup(context, input)),
        );
  };
  return {
    spec: descriptor,
    run: decoded(handler.run),
    ...(destructive === true ? { destructive } : {}),
    ...(cleanup === undefined && cleanupContext === undefined ? {} : { cleanup: clean }),
    ...(failed === undefined
      ? {}
      : {
          failed: (ending, raw) =>
            Effect.matchEffect(inputOf(raw), {
              onFailure: () => Effect.succeed([]),
              onSuccess: (input) => failed(ending, input),
            }),
        }),
    ...(postcondition === undefined ? {} : { postcondition: decoded(postcondition) }),
  };
};

export interface StepEnvironment {
  readonly readDb: ReadDb["Service"];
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

  const record = (change: (checkpoint: Journal.StepCheckpoint) => Journal.StepCheckpoint) =>
    Effect.flatMap(Ref.get(current), (checkpoint) => {
      const next = change(checkpoint);
      return commit(
        Journal.writeCheckpoint(operationId, stepIdx, next).pipe(Effect.as({ result: undefined })),
      ).pipe(Effect.andThen(Ref.set(current, next)));
    });

  const recordWorker = (worker: WorkerCheckpoint) =>
    record((checkpoint) => ({ ...checkpoint, worker }));

  const note: StepContext["note"] = (text) =>
    Effect.flatMap(Ref.get(current), (checkpoint) =>
      (checkpoint.note ?? null) === text
        ? Effect.void
        : record(({ note: _earlier, ...rest }) => (text === null ? rest : { ...rest, note: text })),
    );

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
    const hooks: WorkerHooks<RunWorkerFailure, never> = {
      onCreated: (containerId) => recordWorker({ phase: "created", containerId }),
      onStarted: (containerId, deadlineAt) =>
        recordWorker({ phase: "started", containerId, deadlineAt }),
      onExited: (result) =>
        recordWorker({
          phase: "exited",
          containerId: result.containerId,
          exitCode: result.exitCode,
          logs: result.logs,
        }),
      onTimedOut: (timeout) => recordWorker({ phase: "timed_out", ...timeout }),
    };
    const from = yield* resumePoint((yield* Ref.get(current)).worker);
    return yield* worker.resume({ ...request, operationId, stepIdx }, from, hooks);
  });

  const createWorker: StepContext["createWorker"] = Effect.fn("Steps.createWorker")(
    function* (request) {
      const from = yield* resumePoint((yield* Ref.get(current)).worker);
      if (from.phase !== "fresh") return from.containerId;
      const containerId = yield* worker.create({ ...request, operationId, stepIdx });
      yield* recordWorker({ phase: "created", containerId });
      return containerId;
    },
  );

  const discardWorker: StepContext["discardWorker"] = Effect.gen(function* () {
    const found = yield* worker.findContainers(operationId, stepIdx);
    yield* Effect.forEach(found, worker.remove, { concurrency: 1, discard: true });
    if ((yield* Ref.get(current)).worker === undefined) return;
    yield* record(({ worker: _discarded, ...rest }) => rest);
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
    holdUnit: Holds.holdUnit(environment.readDb, operationId),
    recordWriterStates: (writers) =>
      commit(Effect.as(Journal.writeWriters(operationId, stepIdx, writers), { result: undefined })),
    runWorker,
    createWorker,
    discardWorker,
    note,
    commitStepData: commit,
  };
  const state: JournaledState = {
    input: step.checkpoint.input,
    read: Effect.map(Ref.get(current), storedState),
    commit: commitState,
  };
  return { context, state };
});
