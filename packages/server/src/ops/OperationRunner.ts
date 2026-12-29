/**
 * Runs operations: a list of steps kept in the journal, that goes on after a restart.
 *
 * - An operation, its steps and its locks are written in one commit, which starts its driver.
 * - One fiber drives an operation: it reads the journal, does the one thing the lifecycle says
 *   comes next, and reads again. It keeps nothing in memory, so a restart starts it over.
 * - An operation that ends lets go of its locks in the commit that ends it.
 */
import {
  Access,
  type Events,
  type HistoryVerbs,
  Ids,
  OperationSteps,
  Printable,
} from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { VolumeStartLocks } from "@alloco/core/locks/VolumeStartLocks.ts";
import type * as Machine from "@alloco/core/machines/Machine.ts";
import * as Metrics from "@alloco/core/observability/Metrics.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";
import * as Stream from "effect/Stream";

import type { Forbidden } from "#access/AccessErrors.ts";
import {
  type ActionTargets,
  type Authorized,
  Authorizer,
  type Check,
  type RunFailure,
  type SystemAction,
} from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { type CommitBody, CommitCoordinator, type CommitFailure } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound, type StoreFailure, StoreFull } from "#store/StoreErrors.ts";
import type { Tx } from "#store/WriteSql.ts";

import { type Detail, fileHistory } from "./HistoryEntries.ts";
import * as Holds from "./Holds.ts";
import * as Initiated from "./InitiatedOperations.ts";
import * as Journal from "./Journal.ts";
import * as Locks from "./Locks.ts";
import { OperationBusy, OperationNotRecoverable } from "./OperationErrors.ts";
import * as Lifecycle from "./OperationLifecycle.ts";
import type * as StepDefinitions from "./StepDefinitions.ts";
import * as StepExecution from "./StepExecution.ts";

export interface Submission<E = never, S extends StepDefinitions.Spec = StepDefinitions.AllSpecs> {
  readonly kind: string;
  readonly scope: Events.EventScope;
  readonly steps: ReadonlyArray<StepDefinitions.Definition<S>>;
  readonly locks?: ReadonlyArray<Locks.ResourceLockKey> | undefined;
  /** Checked now with the action, and again when someone recovers the operation. */
  readonly requiredChecks?: ReadonlyArray<Check> | undefined;
  readonly refs?: Journal.OperationRefs | undefined;
  readonly input?: unknown;
  /** `false` leaves it for `resumeAll` to start. */
  readonly autoRun?: boolean | undefined;
  readonly beforeInsert?:
    | ((actor: PrincipalLoader.Actor, operationId: Ids.OperationId) => Effect.Effect<void, E, Tx>)
    | undefined;
  /** A History entry filed with the operation, by who submits it. */
  readonly history?: { readonly verb: HistoryVerbs.Verb; readonly detail: Detail } | undefined;
  readonly afterInsert?:
    | ((operationId: Ids.OperationId) => Effect.Effect<ReadonlyArray<Events.EventDraft>, E, Tx>)
    | undefined;
}

export interface RecordedOperation {
  readonly events: ReadonlyArray<Events.EventDraft>;
  readonly hotUpdates: ReadonlyArray<Effect.Effect<void>>;
}

export const NOTHING_RECORDED: RecordedOperation = { events: [], hotUpdates: [] };

type RecoveryDecision = "retry" | "abandon";

type SubmissionFor<A, E, S extends StepDefinitions.Spec> = Submission<E, S> &
  ("volume.restore" extends A ? { readonly locks: Locks.RestoreLocks } : unknown);

export interface Shape<S extends StepDefinitions.Spec = StepDefinitions.AllSpecs> {
  readonly submit: <A extends Access.Action, E = never, P = never>(
    principal: PrincipalLoader.Principal,
    action: A,
    targets: ActionTargets[A],
    submission: SubmissionFor<A, E, S>,
    underStartBarrier?: <B, F>(submit: Effect.Effect<B, F>) => Effect.Effect<B, F | P>,
  ) => Effect.Effect<Ids.OperationId, RunFailure<OperationBusy | E> | P>;
  readonly submitSystem: <
    A extends Access.Action | SystemAction,
    T extends Access.Targets,
    E = never,
  >(
    reason: string,
    action: A,
    targets: T,
    submission: SubmissionFor<A, E, S>,
  ) => Effect.Effect<Ids.OperationId, OperationBusy | CommitFailure | E>;
  /**
   * Drives every unfinished operation nobody drives, and puts back the servers one that waits for
   * a person had stopped. Answers the operations it started.
   */
  readonly resumeAll: Effect.Effect<ReadonlyArray<Ids.OperationId>, StoreFailure | CommitFailure>;
  /** Decides for an operation that waits for a person, once `ready`. An abandon is awaited. */
  readonly recover: <E = never>(
    principal: PrincipalLoader.Principal,
    operationId: Ids.OperationId,
    decision: RecoveryDecision,
    ready?: Effect.Effect<void, E>,
  ) => Effect.Effect<
    Journal.OperationRecord,
    RunFailure<NotFound | OperationNotRecoverable | Forbidden> | StoreFailure | E
  >;
  readonly abandonBuildIn: (
    proof: Authorized<"build.cancel", ActionTargets["build.cancel"], PrincipalLoader.Caller>,
    now: number,
  ) => Effect.Effect<RecordedOperation, NotFound | OperationNotRecoverable | SqlError.SqlError, Tx>;
  /** The operation, once whoever drives it now is done. */
  readonly awaitOperation: (
    operationId: Ids.OperationId,
  ) => Effect.Effect<Journal.OperationRecord, NotFound | StoreFailure>;
  /** The units an operation took or let go of, after the commit that did. */
  readonly holdChanges: Stream.Stream<Ids.UnitId>;
}

export class OperationRunner extends Context.Service<OperationRunner, Shape>()(
  "alloco/ops/OperationRunner",
) {}

/** What an operation without checks of its own takes. */
const NODE_ADMIN: Check = { action: "node.settings.update", targets: {} };

const isAccessAction = Schema.is(Access.Action);
const isStoreFull = Schema.is(StoreFull);
/** While the disk is full, a step waits: 200 ms, doubling, up to 30 s. */
const storageBackoff = Schedule.exponential("200 millis").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

const isSafetyBackup = Schema.is(
  Schema.Struct({
    tag: Schema.Literal(OperationSteps.BACKUP.store),
    state: Schema.Literal("done"),
    checkpoint: Schema.Struct({
      input: Schema.Struct({ kind: Schema.Literal("safety"), backupId: Ids.BackupId }),
    }),
  }),
);

/** Why the operation stopped: what its failed step says. */
export const failureOf = ({ steps, error }: Journal.OperationRecord) => {
  const failed = steps.find((step) => step.state === "failed");
  return failed && (failed.checkpoint.failure ?? error ?? "the step failed");
};

/** Why the operation ended, and the backups it made that a person can go back to. */
const endingOf = (operation: Journal.OperationRecord) => {
  const error = failureOf(operation) ?? operation.error;
  const backups = operation.steps
    .filter(isSafetyBackup)
    .map((step) => step.checkpoint.input.backupId);
  return backups.length > 0 && operation.kind.startsWith("unit.")
    ? `${error ?? ""}\nSafety backups: ${Arr.join(backups, ", ")}.`.trim()
    : error;
};

/** Says how an operation that just stopped ended. */
const report = Effect.fn("OperationRunner.report")(function* (operation: Journal.OperationRecord) {
  const { id, kind, state, error, createdAt, finishedAt } = operation;
  if (state === "failed" || state === "needs_attention") {
    yield* Effect.logWarning(`operation.${state}`).pipe(
      Effect.annotateLogs({ operationId: id, kind, error: error ?? "" }),
    );
  }
  if (finishedAt === null || state === "running" || state === "needs_attention") return;
  yield* Metrics.operationEnded({
    kind,
    state: state === "done" ? "succeeded" : state,
    durationMs: Math.max(0, finishedAt - createdAt),
  });
});

interface TransitionOptions<E> {
  readonly error?: string | null;
  readonly write?: (
    now: number,
    next: Lifecycle.State,
    current: Journal.OperationRecord,
  ) => Effect.Effect<ReadonlyArray<Events.EventDraft> | void, E, Tx>;
}

const makeTransitions = Effect.fnUntraced(function* (holdChanged: PubSub.PubSub<Ids.UnitId>) {
  const commits = yield* CommitCoordinator;

  const commit = <A, E>(body: CommitBody<A, E>) =>
    commits.commit<A, E>(body).pipe(Loops.retry({ while: isStoreFull, schedule: storageBackoff }));

  const announceHolds = (units: ReadonlyArray<Ids.UnitId>) =>
    Effect.asVoid(PubSub.publishAll(holdChanged, units));

  /** Commits for a step of the operation. */
  const commitFor =
    (operationId: Ids.OperationId): StepDefinitions.StepCommit =>
    (body) =>
      commit(
        Effect.gen(function* () {
          const { releasesLocks, ...committed } = yield* body;
          if (releasesLocks !== true) return committed;
          const now = yield* Clock.currentTimeMillis;
          const operation = yield* Journal.getOperation(operationId);
          const move = yield* Lifecycle.plan(
            operation,
            Lifecycle.releaseRequest(operation.kind, Journal.currentStep(operation)),
          );
          if (move._tag === "Stayed") return yield* Effect.die(move.reason);
          yield* Journal.enter(operation, move, now);
          const { units, events } = yield* Holds.release(operationId, now);
          return {
            ...committed,
            events: [...(committed.events ?? []), ...events],
            hotUpdates: [...(committed.hotUpdates ?? []), announceHolds(units)],
          };
        }),
      );

  /** Moves the operation to its next state. One that ends lets go of its locks. */
  const transition = <E = never>(
    operationId: Ids.OperationId,
    event: Lifecycle.Event | ((current: Journal.OperationRecord) => Lifecycle.Event),
    { error, write }: TransitionOptions<E> = {},
  ) =>
    commit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const current = yield* Journal.getOperation(operationId);
        const move = yield* Lifecycle.plan(
          current,
          typeof event === "function" ? event(current) : event,
        );
        if (move._tag === "Stayed") return yield* Effect.die(move.reason);
        yield* Journal.enter(current, move, now, error);
        const written = write === undefined ? undefined : yield* write(now, move.next, current);
        const operation = yield* Journal.getOperation(operationId);
        const held =
          operation.finishedAt === null
            ? { units: yield* Holds.unitsOf(operationId), events: [] }
            : yield* Holds.release(operationId, now);
        return {
          result: operation,
          events: [...(written ?? []), Journal.changedEvent(operation, now), ...held.events],
          hotUpdates: [announceHolds(held.units)],
        };
      }),
    ).pipe(Effect.tap(report));

  return { commitFor, transition, announceHolds };
});

export type Transitions = Effect.Success<ReturnType<typeof makeTransitions>>;

const make = Effect.fn("OperationRunner.make")(function* (registry: StepDefinitions.StepRegistry) {
  const readDb = yield* ReadDb;
  const authorizer = yield* Authorizer;
  const startLocks = yield* VolumeStartLocks;
  const holdChanged = yield* PubSub.unbounded<Ids.UnitId>();
  const transitions = yield* makeTransitions(holdChanged);
  const { transition, announceHolds } = transitions;
  const steps = yield* StepExecution.make(registry, transitions);

  const read = Effect.fnUntraced(function* (operationId: Ids.OperationId) {
    const found = yield* readDb.read(Journal.readOperation(operationId));
    if (Option.isNone(found)) return yield* NotFound.make({ resource: operationId });
    return found.value;
  });

  const block = (operation: Journal.OperationRecord, reason: string) => {
    const lines = [failureOf(operation), Printable.line(reason)];
    return transition(
      operation.id,
      { _tag: "Blocked" },
      {
        error: Arr.join(
          Arr.filter(lines, (line) => line !== undefined),
          "\n",
        ),
      },
    );
  };

  const drive = Effect.fn("OperationRunner.drive")(function* (operationId: Ids.OperationId) {
    const look = (progress: Machine.Progress) =>
      Effect.map(readDb.read(Journal.getOperation(operationId)), (operation) => ({
        operation,
        action: Lifecycle.next(operation, progress),
      }));
    let progress: Machine.Progress = "fresh";
    for (
      let seen = yield* look(progress);
      seen.action._tag !== "Wait";
      seen = yield* look(progress)
    ) {
      const { operation } = seen;
      const { action } = seen;
      switch (action._tag) {
        case "RunStep":
          yield* steps.runStep(operationId, action.step);
          continue;
        case "Complete":
          yield* transition(operationId, (current) => ({
            _tag: "Completed",
            verified: Option.isNone(Journal.currentStep(current)),
          }));
          return;
        case "StopWorkers": {
          for (const step of action.steps) {
            const stopped = yield* Effect.result(
              steps.stopStepWorker(operationId, step, "abandon"),
            );
            if (Result.isFailure(stopped)) {
              yield* block(operation, stopped.failure.message);
              return;
            }
          }
          if (action.cancel.length > 0) {
            // Committed before cleanup discards anything, so that nobody can retry a step whose
            // inputs are gone.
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
          progress = "stopped";
          continue;
        }
        case "Cleanup": {
          for (const step of action.steps) {
            const cleaned = yield* steps.cleanup(operationId, step.idx, "abandon");
            if (!cleaned) {
              yield* block(operation, `abandon cleanup failed for step ${step.tag}`);
              return;
            }
          }
          progress = "cleaned";
          continue;
        }
        case "Finish":
          yield* transition(
            operationId,
            { _tag: "Cleaned", vacant: operation.steps.length === 0 },
            {
              error: endingOf(operation),
              write: (now, next) =>
                next._tag === "failed" ? steps.leftByFailure(operation, now) : Effect.void,
            },
          );
          return;
      }
    }
  });

  /**
   * A driver that failed outside a step leaves the operation to a person, with the reason. If even
   * that cannot be written, the next `resumeAll` drives it again.
   */
  const stopShort = (operationId: Ids.OperationId) =>
    Effect.fn("OperationRunner.stopShort")(
      function* (cause: Cause.Cause<unknown>) {
        yield* Effect.logError("operation driver failed", cause);
        const operation = yield* readDb.read(Journal.getOperation(operationId));
        const mode = Lifecycle.Operation.modes[operation.phase._tag];
        const reasons = Cause.prettyErrors(cause).map(({ message }) => message);
        const error = Printable.line(`the operation's driver failed: ${Arr.join(reasons, "; ")}`);
        if (mode === "unwind") yield* block(operation, error);
        const step = Journal.currentStep(operation);
        if (mode !== "run" || Option.isNone(step)) return;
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

  const scope = yield* Effect.scope;
  const drivers = new Map<Ids.OperationId, Fiber.Fiber<void, unknown>>();

  /** Runs `work` on the operation once whoever drives it now is done. */
  const launch = Effect.fn("OperationRunner.launch")(function* <E>(
    operationId: Ids.OperationId,
    work: Effect.Effect<void, E>,
  ) {
    const before = drivers.get(operationId);
    const fiber = yield* (before === undefined ? Effect.void : Fiber.await(before)).pipe(
      Effect.andThen(work),
      Effect.catchCauseIf((cause) => !Cause.hasInterrupts(cause), stopShort(operationId)),
      StepExecution.within(operationId),
      // It can run for hours, so it has its own trace.
      Background.forkIn(scope, { trace: "OperationRunner.driveLoop" }),
    );
    drivers.set(operationId, fiber);
    fiber.addObserver(() => {
      if (drivers.get(operationId) === fiber) drivers.delete(operationId);
    });
    return fiber;
  });

  const fork = (operationId: Ids.OperationId) =>
    Effect.asVoid(launch(operationId, drive(operationId)));

  const create = Effect.fn("OperationRunner.create")(function* <E>(
    actor: PrincipalLoader.Actor,
    requiredChecks: ReadonlyArray<Access.Check>,
    submission: Submission<E, StepDefinitions.Spec>,
  ) {
    const { kind, scope: place, refs, input = {}, locks = [], history } = submission;
    if (refs?.requestKey !== undefined) {
      const running = yield* Journal.runningOf(refs.requestKey);
      if (Option.isSome(running)) return { result: running.value };
    }
    const id = yield* Ids.make("op");
    if (submission.beforeInsert !== undefined) yield* submission.beforeInsert(actor, id);
    const now = yield* Clock.currentTimeMillis;
    yield* Journal.insertOperation({
      id,
      kind,
      actor: PrincipalLoader.actorKey(actor),
      scope: place,
      refs,
      input,
      requiredChecks,
      steps: submission.steps,
      now,
    });
    yield* Locks.acquire(id, locks, now);
    const events: Array<Events.EventDraft> = [];
    if (submission.afterInsert !== undefined) {
      const written = yield* submission.afterInsert(id);
      events.push(...written);
    }
    if (history !== undefined) {
      const by = { actor: PrincipalLoader.actorKey(actor), at: now, operationId: id };
      const filed = yield* fileHistory({ ...history, ...by, scope: place });
      events.push(filed);
    }
    const operation = yield* Journal.getOperation(id);
    const held = yield* Holds.changes(id, now);
    return {
      result: id,
      events: [...events, Journal.changedEvent(operation, now), ...held.events],
      hotUpdates: [
        announceHolds(held.units),
        Initiated.started(id),
        ...(submission.autoRun === false ? [] : [fork(id)]),
      ],
    };
  });

  const checksOf = <E>(
    action: Access.Action | SystemAction,
    targets: Access.Targets,
    { requiredChecks = [] }: Submission<E, StepDefinitions.Spec>,
  ): ReadonlyArray<Access.Check> => {
    const checks = [...(isAccessAction(action) ? [{ action, targets }] : []), ...requiredChecks];
    return checks.length === 0 ? [NODE_ADMIN] : checks;
  };

  const submit: Shape<StepDefinitions.Spec>["submit"] = (
    principal,
    action,
    targets,
    submission,
    underStartBarrier,
  ) => {
    const commit = authorizer.run(
      principal,
      action,
      targets,
      (proof) => create(proof.actor, checksOf(action, targets, submission), submission),
      { additionalChecks: submission.requiredChecks },
    );
    return startLocks.withVolumes(
      Locks.volumesOf(submission.locks ?? []),
      underStartBarrier?.(commit) ?? commit,
    );
  };

  const submitSystem: Shape<StepDefinitions.Spec>["submitSystem"] = Effect.fnUntraced(
    function* (reason, action, targets, submission) {
      const locks = submission.locks ?? [];
      const submitted = yield* startLocks.tryVolumes(
        Locks.volumesOf(locks),
        authorizer.runSystem(reason, action, targets, (proof) =>
          create(proof.actor, checksOf(action, targets, submission), submission),
        ),
      );
      if (Option.isNone(submitted)) return yield* OperationBusy.make({ locks });
      return submitted.value;
    },
  );

  const adopt = Effect.fn("OperationRunner.adopt")(function* (operationId: Ids.OperationId) {
    if (drivers.has(operationId)) return false;
    const {
      phase,
      state,
      steps: journaled,
    } = yield* readDb.read(Journal.getOperation(operationId));
    if (phase._tag === "blocked") yield* transition(operationId, { _tag: "Resume" });
    if (phase._tag === "blocked" || state === "running") {
      yield* fork(operationId);
      return true;
    }
    const restored = yield* launch(
      operationId,
      Effect.forEach(
        journaled.filter((step) => step.writers.length > 0),
        (step) => steps.cleanup(operationId, step.idx, "resume"),
        { concurrency: 1, discard: true },
      ),
    );
    yield* Fiber.await(restored);
    return false;
  });

  const resumeAll = Effect.gen(function* () {
    const active = yield* readDb.read(Journal.listActive);
    // One that cannot be read waits for the next pass, and the others go on.
    return yield* Effect.filter(
      active,
      (id) =>
        adopt(id).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterrupts(cause),
            (cause) => Effect.as(Effect.logError("operation could not be resumed", cause), false),
          ),
          StepExecution.within(id),
        ),
      { concurrency: 1 },
    );
  });

  /** Writes a person's decision, in a commit that checked they may take it. */
  const decide = Effect.fn("OperationRunner.decide")(function* (
    actor: PrincipalLoader.Caller,
    operation: Journal.OperationRecord,
    decision: RecoveryDecision,
    now: number,
  ) {
    const { id, state } = operation;
    if (!Lifecycle.recoveryOf(operation).includes(decision)) {
      return yield* OperationNotRecoverable.make({ operationId: id, state });
    }
    const move = yield* Lifecycle.plan(operation, {
      _tag: decision === "retry" ? "Retry" : "Abandon",
    });
    if (move._tag === "Stayed") return yield* Effect.die(move.reason);
    yield* Journal.enter(operation, move, now);
    const step =
      operation.steps.find((candidate) => candidate.state === "needs_attention") ??
      operation.steps.find(({ state }) => state === "cancelled" || state === "failed");
    if (decision === "retry" && step !== undefined) {
      yield* Journal.setStepState(id, step.idx, "waiting", now);
    }
    const appended = yield* fileHistory({
      scope: operation.scope,
      actor: PrincipalLoader.actorKey(actor),
      verb: "operation.recovered",
      // Never the error: it can quote what a worker printed.
      detail: { decision, step: step?.idx ?? 0, tag: step?.tag ?? null },
      at: now,
      operationId: id,
    });
    const changed = yield* Journal.getOperation(id);
    const recorded: RecordedOperation = {
      events: [Journal.changedEvent(changed, now), appended],
      hotUpdates: [fork(id)],
    };
    return recorded;
  });

  const abandonBuildIn: Shape["abandonBuildIn"] = Effect.fn("OperationRunner.abandonBuildIn")(
    function* (proof, now) {
      const { project, resource: buildId } = proof.targets;
      const missing = () => NotFound.make({ resource: buildId });
      const sql = yield* ReadSql;
      const { id } = yield* sql`
        SELECT operation_id AS id FROM build WHERE id = ${buildId} AND project_id = ${project}
      `.pipe(Rows.oneOr(Schema.Struct({ id: Ids.OperationId }), missing));
      const operation = yield* Journal.getOperation(id);
      // `build.cancel` stands in for the rights to recover this one kind of operation.
      const started = [{ action: "build.create", targets: { project } }];
      if (operation.kind !== "build" || !Equal.equals(operation.requiredChecks, started)) {
        return yield* missing();
      }
      return yield* decide(proof.actor, operation, "abandon", now);
    },
  );

  const awaitOperation = Effect.fn("OperationRunner.awaitOperation")(function* (
    operationId: Ids.OperationId,
  ) {
    const driver = drivers.get(operationId);
    if (driver !== undefined) yield* Fiber.await(driver);
    return yield* read(operationId);
  });

  const recover: Shape["recover"] = Effect.fn("OperationRunner.recover")(function* <E>(
    principal: PrincipalLoader.Principal,
    operationId: Ids.OperationId,
    decision: RecoveryDecision,
    ready: Effect.Effect<void, E> = Effect.void,
  ) {
    const { requiredChecks } = yield* read(operationId);
    yield* authorizer.runNeeding(
      principal,
      () =>
        Effect.succeed(
          Arr.isReadonlyArrayNonEmpty(requiredChecks) ? requiredChecks : ([NODE_ADMIN] as const),
        ),
      Effect.fnUntraced(function* ({ actor }) {
        yield* ready;
        const now = yield* Clock.currentTimeMillis;
        const operation = yield* Journal.getOperation(operationId);
        const recorded = yield* decide(actor, operation, decision, now);
        return { result: undefined, ...recorded };
      }),
    );
    return yield* decision === "abandon" ? awaitOperation(operationId) : read(operationId);
  });

  return {
    submit,
    submitSystem,
    resumeAll,
    recover,
    abandonBuildIn,
    awaitOperation,
    holdChanges: Stream.fromPubSub(holdChanged),
  } satisfies Shape<StepDefinitions.Spec>;
});

export const layer = (registry: StepDefinitions.ProductionRegistry) =>
  Layer.effect(OperationRunner, make(registry));

export const layerTest = <R>(
  tag: Context.Service<R, Shape<StepDefinitions.Spec>>,
  registry: StepDefinitions.StepRegistry,
) => Layer.effect(tag, make(registry));
