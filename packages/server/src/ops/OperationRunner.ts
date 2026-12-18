import { Access, type Events, Ids } from "@alloco/contract";
import type { HistoryVerbs } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { SqlClient, type SqlError } from "effect/sql";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as Struct from "effect/Struct";

import { type Authorized, type Check, Authorizer, type RunFailure } from "#access/Authorizer.ts";
import type { Forbidden } from "#access/Errors.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import type { ActionTargets, SystemAction } from "#access/Targets.ts";
import * as Background from "#fibers/Background.ts";
import * as Loops from "#fibers/Loops.ts";
import * as Spans from "#fibers/Spans.ts";
import { VolumeStartLocks } from "#locks/VolumeStartLocks.ts";
import * as Metrics from "#observability/Metrics.ts";
import { type CommitFailure, CommitCoordinator } from "#store/Commit.ts";
import { StoreFull, type StoreFailure, NotFound } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import { WorkerRunner } from "#worker/WorkerRunner.ts";

import {
  type OperationBusy,
  OperationNotRecoverable,
  StepFailed,
  StepRefused,
  UnknownStepTag,
} from "./Errors.ts";
import * as Holds from "./Holds.ts";
import * as Initiated from "./Initiated.ts";
import * as Journal from "./Journal.ts";
import * as Locks from "./Locks.ts";
import * as Steps from "./Steps.ts";

const VOLUME_PREFIX = "vol:";

export interface Submission<E = never> {
  readonly kind: string;
  /** Scope under which the operation's `operation.changed` events are published. */
  readonly scope: Events.EventScope;
  readonly steps: ReadonlyArray<Steps.StepDefinition>;
  readonly locks?: ReadonlyArray<Locks.ResourceLockKey> | undefined;
  /** Extra policy checks evaluated at submit and persisted so recovery re-enforces the exact same rights. */
  readonly requiredChecks?: ReadonlyArray<Check> | undefined;
  readonly refs?: Journal.OperationRefs | undefined;
  readonly input?: unknown;
  /** When `false`, skips launching a driver fiber immediately so `resumeAll` picks it up later. */
  readonly autoRun?: boolean | undefined;
  /** Runs inside the submit transaction after authorization and before inserting the operation and locks. */
  readonly beforeInsert?:
    | ((
        actor: PrincipalLoader.Actor,
        operationId: Ids.OperationId,
      ) => Effect.Effect<void, E, SqlClient.SqlClient>)
    | undefined;
  /** A History entry filed with the operation, under the submitter and the operation's scope. */
  readonly history?:
    | { readonly verb: HistoryVerbs.Verb; readonly detail: Readonly<Record<string, string>> }
    | undefined;
  /** Runs inside the submit transaction after inserting the operation and locks; returned events commit together. */
  readonly afterInsert?:
    | ((
        operationId: Ids.OperationId,
      ) => Effect.Effect<ReadonlyArray<Events.EventDraft>, E, SqlClient.SqlClient>)
    | undefined;
}

type RecoveryDecision = "retry" | "abandon";

type RecoverFailure = RunFailure<NotFound | OperationNotRecoverable | Forbidden> | StoreFailure;

interface Shape {
  /** Persists the operation, its steps, and its locks in one gated transaction, then launches a driver fiber. */
  readonly submit: <A extends Access.Action, E = never>(
    principal: PrincipalLoader.Principal,
    action: A,
    targets: ActionTargets[A],
    submission: Submission<E>,
  ) => Effect.Effect<Ids.OperationId, RunFailure<OperationBusy | E>>;
  readonly submitSystem: <
    A extends Access.Action | SystemAction,
    T extends Access.Targets,
    E = never,
  >(
    reason: string,
    action: A,
    targets: T,
    submission: Submission<E>,
  ) => Effect.Effect<Ids.OperationId, OperationBusy | CommitFailure | E>;
  /** Adopts unfinished operations after boot or engine reconnect, continuing running ones and resuming quiesced writers. */
  readonly resumeAll: Effect.Effect<ReadonlyArray<Ids.OperationId>, StoreFailure | CommitFailure>;
  /**
   * Applies a `retry` or `abandon` decision to a `needs_attention` operation after re-checking its
   * stored `requiredChecks`. Abandon awaits completion before returning.
   */
  readonly recover: (
    principal: PrincipalLoader.Principal,
    operationId: Ids.OperationId,
    decision: RecoveryDecision,
  ) => Effect.Effect<Journal.OperationRecord, RecoverFailure>;
  /**
   * Abandons a `needs_attention` operation inside the caller's gated transaction; callers must
   * authorize rights covering the operation's `requiredChecks` and commit the returned events
   * before calling `awaitOperation`.
   */
  readonly abandonIn: (
    proof: Authorized<Access.Action, unknown, PrincipalLoader.Caller>,
    operationId: Ids.OperationId,
    now: number,
  ) => Effect.Effect<
    RecordedOperation,
    NotFound | OperationNotRecoverable | SqlError.SqlError,
    SqlClient.SqlClient
  >;
  /** Awaits the active driver fiber for `operationId` (if any) and returns its persisted record. */
  readonly awaitOperation: (
    operationId: Ids.OperationId,
  ) => Effect.Effect<Journal.OperationRecord, NotFound | StoreFailure>;
  /** Best-effort wake-up stream of unit IDs whose operation hold changed after commit. */
  readonly holdChanges: Stream.Stream<Ids.UnitId>;
}

export interface RecordedOperation {
  readonly events: ReadonlyArray<Events.EventDraft>;
  readonly hotUpdates: ReadonlyArray<Effect.Effect<void>>;
}

export const NOTHING_RECORDED: RecordedOperation = { events: [], hotUpdates: [] };

export class OperationRunner extends Context.Service<OperationRunner, Shape>()(
  "alloco/ops/OperationRunner",
) {}

/** Retry backoff while the disk is full: 200 ms, doubling, capped at 30 s. */
const storageBackoff = Schedule.exponential("200 millis").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

const isStoreFull = Schema.is(StoreFull);
const isAccessAction = Schema.is(Access.Action);
const isAccessScope = Schema.is(Access.Scope);

const NODE_ADMIN: Check = { action: "node.settings.update", targets: {} };

/** History payload for recovery; intentionally omits operation error strings that may contain worker output. */
const RecoveryDetail = Schema.Struct({
  decision: Schema.Literals(["retry", "abandon"]),
  step: Schema.Int,
  tag: Schema.NullOr(Schema.String),
});
const encodeRecoveryJson = Schema.encodeEffect(Schema.fromJsonString(RecoveryDetail));

const encodeRecovery = (detail: typeof RecoveryDetail.Type) =>
  Effect.orDie(encodeRecoveryJson(detail));

const notFound = (operationId: Ids.OperationId) => () => NotFound.make({ resource: operationId });

interface Ancestry {
  readonly org: Ids.OrgId | null;
  readonly project: Ids.ProjectId | null;
  readonly unit: Ids.UnitId | null;
}

const NO_PLACE: Ancestry = { org: null, project: null, unit: null };

const AncestryRow = Schema.Struct({
  organisation_id: Ids.OrgId,
  project_id: Schema.NullOr(Ids.ProjectId),
});

const ancestryOf = Effect.fn("OperationRunner.ancestryOf")(function* (scope: Events.EventScope) {
  if (!isAccessScope(scope)) return NO_PLACE;
  const place = Access.parseScope(scope);
  if (place.kind === "node") return NO_PLACE;
  if (place.kind === "org") return { ...NO_PLACE, org: place.id };
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* (
    place.kind === "project"
      ? sql`SELECT organisation_id, id AS project_id FROM project WHERE id = ${place.id}`
      : sql`
          SELECT p.organisation_id, p.id AS project_id
          FROM unit u JOIN project p ON p.id = u.project_id WHERE u.id = ${place.id}
        `
  ).pipe(Rows.all(AncestryRow));
  const ancestry: Ancestry = {
    org: row?.organisation_id ?? null,
    project: row?.project_id ?? null,
    unit: place.kind === "unit" ? place.id : null,
  };
  return ancestry;
});

const encodeHistoryDetail = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

/** Files a History entry about `operation` under its scope's org, project and unit. */
const fileHistory = Effect.fn("OperationRunner.fileHistory")(function* (
  actor: PrincipalLoader.Actor,
  operation: { readonly id: Ids.OperationId; readonly scope: Events.EventScope },
  verb: HistoryVerbs.Verb,
  detailJson: string,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const entryId = yield* Ids.make("aud");
  const place = yield* ancestryOf(operation.scope);
  yield* sql`
    INSERT INTO history_entry
      (id, at, organisation_id, project_id, unit_id, actor, verb, detail_json, operation_id)
    VALUES (${entryId}, ${now}, ${place.org}, ${place.project}, ${place.unit},
      ${PrincipalLoader.actorKey(actor)}, ${verb}, ${detailJson}, ${operation.id})
  `;
  const appended: Events.EventDraft = {
    type: "history.appended",
    at: DateTime.makeUnsafe(now),
    scope: operation.scope,
    resourceId: entryId,
    revision: null,
    data: { entryId },
  };
  return appended;
});

const checksForSubmit = <E>(
  action: Access.Action | SystemAction,
  targets: Access.Targets,
  submission: Submission<E>,
): ReadonlyArray<Access.Check> => {
  const list: Array<Access.Check> = [
    ...(isAccessAction(action) ? [{ action, targets }] : []),
    ...(submission.requiredChecks ?? []),
  ];
  return list.length === 0 ? [NODE_ADMIN] : list;
};

const stateDone = (operationId: Ids.OperationId, now: number) =>
  Effect.all(
    [
      Locks.releaseForOperation(operationId),
      Journal.setOperationState(operationId, "done", null, now),
    ],
    { concurrency: 1, discard: true },
  );

interface Ending {
  readonly state: "cancelled" | "failed";
  readonly error: string | null;
}

const stateEnded = (operationId: Ids.OperationId, ending: Ending, now: number) =>
  Effect.all(
    [
      Locks.releaseForOperation(operationId),
      Journal.cancelOpenSteps(operationId, now),
      Journal.setOperationState(operationId, ending.state, ending.error, now),
    ],
    { concurrency: 1, discard: true },
  );

const isStepRefused = Schema.is(StepRefused);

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

const withoutId = (all: ReadonlySet<Ids.OperationId>, id: Ids.OperationId) => {
  const next = new Set(all);
  next.delete(id);
  return next;
};

const withoutWorker = (checkpoint: Journal.StepCheckpoint): Journal.StepCheckpoint =>
  Struct.omit(checkpoint, ["worker"]);

const failureOf = (operation: Journal.OperationRecord): Option.Option<string> =>
  Option.map(
    Arr.findFirst(operation.steps, (step) => step.state === "failed"),
    (step) => step.checkpoint.failure ?? operation.error ?? "the step failed",
  );

/**
 * Returns true once termination is irreversible in the journal (a step is `cancelled` or `failed`
 * on an open operation), allowing crash recovery to finish abandoning without re-running steps.
 */
const endDecided = (operation: Journal.OperationRecord) =>
  (operation.state === "running" || operation.state === "needs_attention") &&
  Arr.some(operation.steps, (step) => step.state === "cancelled" || step.state === "failed");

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

const ENDS: Readonly<Partial<Record<Events.OperationState, Metrics.OperationEnd>>> = {
  done: "succeeded",
  failed: "failed",
  cancelled: "cancelled",
};

const countEnded = (operation: Journal.OperationRecord) => {
  const state = ENDS[operation.state];
  return state === undefined || operation.finishedAt === null
    ? Effect.void
    : Metrics.operationEnded({
        kind: operation.kind,
        state,
        durationMs: Math.max(0, operation.finishedAt - operation.createdAt),
      });
};

const within =
  (operationId: Ids.OperationId, stepIdx?: number) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) => {
    const annotations =
      stepIdx === undefined ? { operationId } : { operationId, stepIdx: String(stepIdx) };
    return effect.pipe(Effect.annotateLogs(annotations), Effect.annotateSpans(annotations));
  };

const make = Effect.fn("OperationRunner.make")(function* (registry: Steps.StepRegistry) {
  const commits = yield* CommitCoordinator;
  const readDb = yield* ReadDb;
  const authorizer = yield* Authorizer;
  const startLocks = yield* VolumeStartLocks;
  const worker = yield* WorkerRunner;
  /**
   * Abandons requested on this boot that have not yet cancelled the operation's steps. Until
   * then nothing is discarded, so a restart may safely forget the request. After that, the
   * journal records it (`endDecided`).
   */
  const abandons = yield* Ref.make<ReadonlySet<Ids.OperationId>>(new Set());
  const driveState = yield* Ref.make<
    ReadonlyMap<Ids.OperationId, { readonly token: symbol; readonly state: "running" | "rerun" }>
  >(new Map());
  const fibers = yield* FiberMap.make<Ids.OperationId>();

  const handlerOf = (tag: string) => Record.get(registry.steps, tag);

  /** Commits through the coordinator, retrying with backoff while the disk is full. */
  const commit: Steps.StepCommit = <A, E>(body: Steps.StepBody<A, never, E>) =>
    commits
      .commit<A, E | SqlError.SqlError>(body)
      .pipe(Loops.retry({ while: isStoreFull, schedule: storageBackoff }));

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

  const holdChanged = yield* PubSub.unbounded<Ids.UnitId>();

  const announceHolds = (units: ReadonlyArray<Ids.UnitId>) =>
    units.length === 0 ? Effect.void : Effect.asVoid(PubSub.publishAll(holdChanged, units));

  const unitsHeldBy = (operationId: Ids.OperationId) =>
    Holds.unitsOf(operationId).pipe(Effect.orElseSucceed((): ReadonlyArray<Ids.UnitId> => []));

  const transition = <E>(
    operationId: Ids.OperationId,
    change: (
      now: number,
    ) => Effect.Effect<ReadonlyArray<Events.EventDraft> | void, E, SqlClient.SqlClient>,
  ) =>
    commit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const held = yield* unitsHeldBy(operationId);
        const written = yield* change(now);
        const done = yield* announced(operationId, now);
        return {
          ...done,
          events: [...(written ?? []), ...done.events],
          hotUpdates: [announceHolds(held)],
        };
      }),
    ).pipe(Effect.tap(logStopped), Effect.tap(countEnded));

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
              onSome: (failed) =>
                failed({ operationId: operation.id, input: step.checkpoint.input, at }),
            },
          ),
        { concurrency: 1 },
      ),
      Arr.flatten,
    );

  const cleanupStep = Effect.fn("OperationRunner.cleanup")(function* (
    operationId: Ids.OperationId,
    stepIdx: number,
    reason: Steps.CleanupReason,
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
    const outcome = yield* settled(tag, () =>
      hook({
        operationId,
        stepIdx,
        tag,
        reason,
        input: step.value.checkpoint.input,
        writers,
      }),
    );
    if (Result.isFailure(outcome)) {
      yield* Effect.logWarning("operation cleanup failed", outcome.failure.message);
      return false;
    }
    if (writers.length > 0) {
      yield* commit(
        Effect.as(Journal.writeWriters(operationId, stepIdx, []), { result: undefined }),
      );
    }
    return true;
  });

  const cleanup = (operationId: Ids.OperationId, stepIdx: number, reason: Steps.CleanupReason) =>
    cleanupStep(operationId, stepIdx, reason).pipe(within(operationId, stepIdx));

  const attention = Effect.fn("OperationRunner.attention")(function* (
    operationId: Ids.OperationId,
    stepIdx: number,
    error: Steps.StepError,
  ) {
    yield* transition(operationId, (now) =>
      Effect.andThen(
        Journal.setStepState(operationId, stepIdx, "needs_attention", now),
        Journal.setOperationState(operationId, "needs_attention", error.message, now),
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
    // The recorded worker, plus any worker recreated under a new id with the same labels.
    const recorded = step.checkpoint.worker?.containerId;
    const labelled = yield* worker.findContainers(operationId, step.idx);
    const found = Arr.dedupe(recorded === undefined ? labelled : [recorded, ...labelled]);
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
    yield* commit(
      Effect.as(Journal.writeCheckpoint(operationId, step.idx, withoutWorker(step.checkpoint)), {
        result: undefined,
      }),
    );
    return true;
  });

  /**
   * Stops every step's worker and runs every cleanup, then releases the locks and ends the
   * operation `cancelled` (or `failed`, for a step failure). If anything fails, the operation
   * waits on a person with the reason and keeps everything held. Before its steps are cancelled a
   * retry is still possible; after that, the next `resumeAll` retries the abandon.
   */
  const abandon = Effect.fn("OperationRunner.abandon")(function* (
    operation: Journal.OperationRecord,
    failure?: string,
  ) {
    const id = operation.id;
    const failAbandon = (reason: string) =>
      transition(id, (now) =>
        Journal.setOperationState(
          id,
          "needs_attention",
          failure === undefined ? reason : `${failure}; ${reason}`,
          now,
        ),
      );
    for (const step of operation.steps) {
      const stopped = yield* Effect.result(stopStepWorker(id, step, false));
      if (Result.isFailure(stopped)) {
        yield* failAbandon(`abandon could not stop worker: ${stopped.failure.message}`);
        return;
      }
      if (!stopped.success) {
        yield* failAbandon("abandon could not confirm worker exit");
        return;
      }
    }
    const needsCleanup = Arr.filter(
      operation.steps,
      (step) =>
        step.writers.length > 0 ||
        step.state === "needs_attention" ||
        step.state === "running" ||
        step.state === "cancelled" ||
        step.state === "failed",
    );
    const toCancel = Arr.filter(
      needsCleanup,
      (step) => step.state === "needs_attention" || step.state === "running",
    );
    if (toCancel.length > 0) {
      // Point of no return: mark active steps cancelled before cleanup discards anything, so a
      // crash or cleanup failure can never allow a retry after its inputs are gone.
      yield* transition(id, (now) =>
        Effect.forEach(toCancel, (step) => Journal.setStepState(id, step.idx, "cancelled", now), {
          concurrency: 1,
          discard: true,
        }),
      );
    }
    for (const step of needsCleanup) {
      const cleaned = yield* cleanup(id, step.idx, "abandon");
      if (!cleaned) {
        yield* failAbandon(`abandon cleanup failed for step ${step.tag}`);
        return;
      }
    }
    const ending: Ending = {
      state: failure === undefined ? "cancelled" : "failed",
      error: failure ?? operation.error,
    };
    yield* transition(id, (now) =>
      Effect.andThen(
        stateEnded(id, ending, now),
        ending.state === "failed" ? leftByFailure(operation, now) : Effect.succeed([]),
      ),
    );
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
    error: Steps.StepError,
  ) {
    const operation = yield* transition(operationId, (now) =>
      Effect.flatMap(readOrDie(operationId), (current) =>
        isStepRefused(error) || !destructiveStarted(current)
          ? Journal.markStepFailed(
              operationId,
              stepIdx,
              error.message,
              now,
              isStepRefused(error) ? error.problem : undefined,
            )
          : Effect.andThen(
              Journal.setStepState(operationId, stepIdx, "needs_attention", now),
              Journal.setOperationState(operationId, "needs_attention", error.message, now),
            ),
      ),
    );
    if (!endDecided(operation)) yield* cleanup(operationId, stepIdx, "attention");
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
    handler: Steps.StepHandler,
    tag: string,
    context: Steps.StepContext,
    state: Steps.JournaledState,
  ): Effect.Effect<Result.Result<void, Steps.StepError>> => {
    const { postcondition } = handler;
    if (postcondition === undefined) return Effect.succeed(Result.succeed(undefined));
    return Effect.map(
      settled(tag, () => postcondition(context, state)),
      Result.mapError((error) =>
        StepFailed.make({
          reason: `Step ${tag} finished, but its result could not be verified. ${error.message}`,
        }),
      ),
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
      yield* transition(operationId, (now) => Journal.markStepRunning(operationId, step.idx, now));
    }
    const { context, state } = yield* Steps.makeContext(
      { operationId, commit, worker },
      step.state === "waiting" ? { ...step, attempts: step.attempts + 1 } : step,
    );
    const ran = yield* settled(step.tag, () => handler.value.run(context, state));
    const outcome = Result.isSuccess(ran)
      ? yield* holds(handler.value, step.tag, context, state)
      : ran;
    if (Result.isSuccess(outcome)) {
      yield* transition(operationId, (now) =>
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
      const { context, state } = yield* Steps.makeContext(
        { operationId: operation.id, commit, worker },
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
      yield* transition(operation.id, (now) =>
        Journal.setStepState(operation.id, step.idx, "waiting", now),
      );
    }
  });

  const drive = Effect.fn("OperationRunner.drive")(function* (operationId: Ids.OperationId) {
    // Re-verify done steps once per drive. A fresh submit has none; every retry, resume and
    // re-drive starts a new drive.
    let verified = false;
    // oxlint-disable-next-line alloco/no-span-around-loop -- a pass per step of one operation, which ends: this span is that operation's trace.
    while (true) {
      if ((yield* Ref.get(abandons)).has(operationId)) {
        return yield* Effect.flatMap(
          readDb.read(Journal.readOperation(operationId)),
          Option.match({
            onNone: () => Effect.void,
            onSome: (operation) =>
              operation.state === "needs_attention"
                ? abandon(operation, Option.getOrUndefined(failureOf(operation)))
                : Effect.void,
          }),
        ).pipe(Effect.ensuring(Ref.update(abandons, (all) => withoutId(all, operationId))));
      }
      const found = yield* readDb.read(Journal.readOperation(operationId));
      if (Option.isNone(found)) return;
      const operation = found.value;
      if (endDecided(operation)) {
        return yield* abandon(operation, Option.getOrUndefined(failureOf(operation)));
      }
      if (operation.state !== "running") return;
      if (!verified) {
        verified = true;
        yield* reverify(operation);
        continue;
      }
      const step = Journal.currentStep(operation);
      if (Option.isNone(step)) {
        yield* transition(operationId, (now) => stateDone(operationId, now));
        return;
      }
      // Loop on `false` too: recovery may have retried the operation while cleanup was running.
      yield* runStep(operationId, step.value);
    }
  });

  const claimDrive = (operationId: Ids.OperationId) =>
    Ref.modify(driveState, (current) => {
      const next = new Map(current);
      const existing = next.get(operationId);
      if (existing !== undefined) {
        next.set(operationId, { token: existing.token, state: "rerun" });
        return [undefined, next] as const;
      }
      const token = Symbol(operationId);
      next.set(operationId, { token, state: "running" });
      return [token, next] as const;
    });

  const settleDrive = (operationId: Ids.OperationId, token: symbol) =>
    Ref.modify(driveState, (current) => {
      const existing = current.get(operationId);
      if (existing?.token !== token) return ["exit" as const, current];
      const next = new Map(current);
      if (existing.state === "rerun") {
        next.set(operationId, { token, state: "running" });
        return ["loop" as const, next];
      }
      next.delete(operationId);
      return ["exit" as const, next];
    });

  const clearDrive = (operationId: Ids.OperationId, token: symbol) =>
    Ref.update(driveState, (current) => {
      if (current.get(operationId)?.token !== token) return current;
      const next = new Map(current);
      next.delete(operationId);
      return next;
    });

  // An operation can run for hours, polling as it goes: it starts its own trace, linked to the
  // request, boot or resume pass that launched it, rather than grow that one.
  const driveLoop = Effect.fnUntraced(function* (operationId: Ids.OperationId, token: symbol) {
    let keepGoing = true;
    while (keepGoing) {
      yield* drive(operationId).pipe(
        Effect.catchCauseIf((cause) => !Cause.hasInterrupts(cause), stopShort(operationId)),
      );
      keepGoing = (yield* settleDrive(operationId, token)) === "loop";
    }
  });

  /**
   * Handles a driver failure outside any step. An operation left `running` would claim a driver it
   * no longer has, so it is set to wait on a person with the reason. One whose end is already
   * decided keeps its steps as they are, for the next `resumeAll` to finish. If even that write
   * fails, it stays `running` for the next `resumeAll` to drive.
   */
  const stopShort = (operationId: Ids.OperationId) =>
    Effect.fn("OperationRunner.stopShort")(
      function* (cause: Cause.Cause<Effect.Error<ReturnType<typeof drive>>>) {
        yield* Effect.logError("operation driver failed", cause);
        const operation = yield* readDb.read(readOrDie(operationId));
        if (operation.state !== "running") return;
        const step = Journal.currentStep(operation);
        if (Option.isNone(step)) return;
        const reason = Arr.join(
          Arr.map(Cause.prettyErrors(cause), (error) => error.message),
          "; ",
        );
        if (endDecided(operation)) {
          const why = `the operation's driver failed: ${reason}`;
          const failure = Option.getOrUndefined(failureOf(operation));
          yield* transition(operationId, (now) =>
            Journal.setOperationState(
              operationId,
              "needs_attention",
              failure === undefined ? why : `${failure}; ${why}`,
              now,
            ),
          );
          return;
        }
        yield* transition(operationId, (now) =>
          Effect.andThen(
            Journal.setStepState(operationId, step.value.idx, "needs_attention", now),
            Journal.setOperationState(
              operationId,
              "needs_attention",
              `the operation's driver failed: ${reason}`,
              now,
            ),
          ),
        );
      },
      Effect.catchCause((cause) =>
        Effect.logError("operation left running for the next resume", cause),
      ),
    );

  /** Launches a driver fiber or queues a guaranteed re-drive if one is already finishing. */
  const fork = (operationId: Ids.OperationId) =>
    Effect.flatMap(claimDrive(operationId), (token) =>
      token === undefined
        ? Effect.void
        : driveLoop(operationId, token).pipe(
            Effect.onInterrupt(() => clearDrive(operationId, token)),
            within(operationId),
            // Its own trace, linked to the request, boot or resume pass that started it.
            Background.run(fibers, operationId, { trace: "OperationRunner.driveLoop" }),
          ),
    );

  const create = Effect.fn("OperationRunner.create")(function* <E>(
    actor: PrincipalLoader.Actor,
    requiredChecks: ReadonlyArray<Access.Check>,
    submission: Submission<E>,
  ) {
    const id = yield* Ids.make("op");
    if (submission.beforeInsert !== undefined) yield* submission.beforeInsert(actor, id);
    const now = yield* Clock.currentTimeMillis;
    yield* Journal.insertOperation({
      id,
      kind: submission.kind,
      actor: PrincipalLoader.actorKey(actor),
      scope: submission.scope,
      refs: submission.refs,
      input: submission.input ?? {},
      requiredChecks,
      steps: submission.steps,
      now,
    });
    yield* Locks.acquire(id, submission.locks ?? [], now);
    const written = submission.afterInsert === undefined ? [] : yield* submission.afterInsert(id);
    const history = submission.history;
    const filed =
      history === undefined
        ? []
        : [
            yield* Effect.flatMap(Effect.orDie(encodeHistoryDetail(history.detail)), (detail) =>
              fileHistory(actor, { id, scope: submission.scope }, history.verb, detail, now),
            ),
          ];
    const { events } = yield* announced(id, now);
    const held = yield* unitsHeldBy(id);
    // Launched after the commit, still inside it: an interrupt landing once the operation is
    // durable must not leave it running with nobody driving it.
    return {
      result: id,
      events: [...written, ...filed, ...events],
      hotUpdates: [
        announceHolds(held),
        Initiated.started(id),
        ...(submission.autoRun === false ? [] : [fork(id)]),
      ],
    };
  });

  /**
   * Takes a submission's volume locks under those volumes' start barrier. A unit start holds the
   * barrier between its busy check and `docker start`, so no operation lock (and no worker) can
   * land in that window. A start after this commit sees the lock; a start before it is seen
   * running by the operation.
   */
  const barred = <A, E, R>(submission: Submission<unknown>, effect: Effect.Effect<A, E, R>) =>
    startLocks.withVolumes(
      Arr.filterMap(submission.locks ?? [], (key) =>
        Str.startsWith(VOLUME_PREFIX)(key)
          ? Result.succeed(key.slice(VOLUME_PREFIX.length))
          : Result.failVoid,
      ),
      effect,
    );

  const submit: Shape["submit"] = (principal, action, targets, submission) => {
    const requiredChecks = checksForSubmit(action, targets, submission);
    return barred(
      submission,
      authorizer.run(
        principal,
        action,
        targets,
        (proof) => create(proof.actor, requiredChecks, submission),
        { additionalChecks: submission.requiredChecks },
      ),
    );
  };

  const submitSystem: Shape["submitSystem"] = (reason, action, targets, submission) => {
    const requiredChecks = checksForSubmit(action, targets, submission);
    return barred(
      submission,
      authorizer.runSystem(reason, action, targets, (proof) =>
        create(proof.actor, requiredChecks, submission),
      ),
    );
  };

  const adopt = Effect.fn("OperationRunner.adopt")(function* (operationId: Ids.OperationId) {
    if (yield* FiberMap.has(fibers, operationId)) return false;
    const operation = yield* readDb.read(readOrDie(operationId));
    // Running, or its end already decided (an abandon or step failure interrupted by a crash or
    // failed cleanup): either way, drive it on.
    if (operation.state === "running" || endDecided(operation)) {
      yield* fork(operationId);
      return true;
    }
    const dirty = Arr.filter(operation.steps, (step) => step.writers.length > 0);
    if (dirty.length === 0) return false;
    const token = yield* claimDrive(operationId);
    if (token === undefined) return false;
    const cleaned = yield* Deferred.make<void>();
    yield* Background.run(
      fibers,
      operationId,
    )(
      Effect.gen(function* () {
        yield* Effect.forEach(dirty, (step) => cleanup(operationId, step.idx, "resume"), {
          concurrency: 1,
          discard: true,
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterrupts(cause),
            (cause) => Effect.logError("operation cleanup stopped", cause),
          ),
          Effect.ensuring(Deferred.succeed(cleaned, undefined)),
        );
        if ((yield* settleDrive(operationId, token)) === "loop") {
          yield* driveLoop(operationId, token).pipe(Spans.ownTrace("OperationRunner.driveLoop"));
        }
      }).pipe(
        Effect.onInterrupt(() => clearDrive(operationId, token)),
        within(operationId),
      ),
    );
    yield* Deferred.await(cleaned);
    return false;
  });

  const resumeAll: Shape["resumeAll"] = Effect.gen(function* () {
    const active = yield* readDb.read(Journal.listActive);
    // An operation that cannot be adopted (defect or failed read) is logged and left for the next
    // pass; the others still resume, so their locks are not blocked by it.
    const adopted = yield* Effect.forEach(
      active,
      (id) =>
        adopt(id).pipe(
          Effect.map((running) => (running ? Option.some(id) : Option.none())),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterrupts(cause),
            (cause) =>
              Effect.as(Effect.logError("operation could not be resumed", cause), Option.none()),
          ),
          within(id),
        ),
      { concurrency: 1 },
    );
    return Arr.getSomes(adopted);
  });

  const recordRecovery = Effect.fn("OperationRunner.recordRecovery")(function* (
    actor: PrincipalLoader.Actor,
    operation: Journal.OperationRecord,
    stepIdx: number,
    decision: RecoveryDecision,
    now: number,
  ) {
    const tag = Arr.findFirst(operation.steps, (step) => step.idx === stepIdx).pipe(
      Option.map((step) => step.tag),
      Option.getOrNull,
    );
    const detail = yield* encodeRecovery({ decision, step: stepIdx, tag });
    return yield* fileHistory(actor, operation, "operation.recovered", detail, now);
  });

  /**
   * Records `decision` on an operation waiting on a person, inside the caller's transaction. A
   * retry sets it running again; an abandon claims it. Either way it is driven after the commit.
   */
  const recoverIn = Effect.fn("OperationRunner.recoverIn")(function* (
    actor: PrincipalLoader.Caller,
    operationId: Ids.OperationId,
    decision: RecoveryDecision,
    now: number,
  ) {
    const found = yield* Journal.readOperation(operationId);
    const operation = yield* Effect.fromOption(found, notFound(operationId));
    const step = Arr.findFirst(
      operation.steps,
      (candidate) => candidate.state === "needs_attention",
    );
    // Refuse while an abandon is in progress; an abandon stopped by a failed cleanup may be
    // retried.
    const ending =
      (yield* Ref.get(abandons)).has(operationId) ||
      (endDecided(operation) && (yield* Ref.get(driveState)).has(operationId));
    const recoverable =
      operation.state === "needs_attention" &&
      !ending &&
      (decision === "abandon" || Option.isSome(step));
    if (!recoverable) {
      return yield* OperationNotRecoverable.make({ operationId, state: operation.state });
    }
    const stepIdx = Option.orElse(step, () =>
      Arr.findFirst(
        operation.steps,
        (candidate) => candidate.state === "cancelled" || candidate.state === "failed",
      ),
    ).pipe(Option.match({ onNone: () => 0, onSome: (value) => value.idx }));
    let events: ReadonlyArray<Events.EventDraft> = [];
    if (decision === "retry") {
      // Keep the worker record: `runStep` removes the worker (outside SQLite) before the new
      // attempt.
      yield* Journal.setStepState(operationId, stepIdx, "waiting", now);
      yield* Journal.setOperationState(operationId, "running", null, now);
      events = (yield* announced(operationId, now)).events;
    }
    const appended = yield* recordRecovery(actor, operation, stepIdx, decision, now);
    const claim =
      decision === "abandon" ? [Ref.update(abandons, (all) => new Set([...all, operationId]))] : [];
    const recorded: RecordedOperation = {
      events: [...events, appended],
      hotUpdates: [...claim, fork(operationId)],
    };
    return recorded;
  });

  const abandonIn: Shape["abandonIn"] = (proof, operationId, now) =>
    recoverIn(proof.actor, operationId, "abandon", now);

  const recover: Shape["recover"] = Effect.fn("OperationRunner.recover")(
    function* (principal, operationId, decision) {
      const existing = yield* readDb.read(Journal.readOperation(operationId));
      const initial = yield* Effect.fromOption(existing, notFound(operationId));
      const [primary = NODE_ADMIN, ...rest] = initial.requiredChecks;
      yield* authorizer.run(
        principal,
        primary.action,
        primary.targets,
        Effect.fn("OperationRunner.recoverBody")(function* (proof) {
          const now = yield* Clock.currentTimeMillis;
          const recorded = yield* recoverIn(proof.actor, operationId, decision, now);
          return { result: undefined, ...recorded };
        }),
        { additionalChecks: rest },
      );
      if (decision === "abandon") return yield* awaitOperation(operationId);
      return yield* readDb.read(readOrDie(operationId));
    },
  );

  const awaitOperation: Shape["awaitOperation"] = Effect.fn("OperationRunner.awaitOperation")(
    function* (operationId) {
      const fiber = yield* FiberMap.get(fibers, operationId);
      if (Option.isSome(fiber)) yield* Fiber.await(fiber.value);
      const found = yield* readDb.read(Journal.readOperation(operationId));
      return yield* Effect.fromOption(found, notFound(operationId));
    },
  );

  return OperationRunner.of({
    submit,
    submitSystem,
    resumeAll,
    recover,
    abandonIn,
    awaitOperation,
    holdChanges: Stream.fromPubSub(holdChanged),
  });
});

export const layer = (registry: Steps.StepRegistry) =>
  Layer.effect(OperationRunner, make(registry));
