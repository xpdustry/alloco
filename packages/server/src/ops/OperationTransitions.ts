import { type Events, Ids, OperationSteps } from "@alloco/contract";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Metrics from "@alloco/core/observability/Metrics.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Record from "effect/Record";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { type CommitBody, CommitCoordinator } from "#store/Commit.ts";
import { StoreFull, NotFound } from "#store/StoreErrors.ts";
import { type Tx, WriteSql } from "#store/WriteSql.ts";

import * as Holds from "./Holds.ts";
import * as Journal from "./Journal.ts";
import * as Lifecycle from "./OperationLifecycle.ts";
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

const isStoreFull = Schema.is(StoreFull);

export const notFound = (operationId: Ids.OperationId) => () =>
  NotFound.make({ resource: operationId });

export const stateDone = (operationId: Ids.OperationId, now: number) =>
  Journal.setOperationState(operationId, "done", null, now);

interface Ending {
  readonly state: "cancelled" | "failed";
  readonly error: string | null;
}

export const stateEnded = (operationId: Ids.OperationId, ending: Ending, now: number) =>
  Effect.andThen(
    Journal.cancelOpenSteps(operationId, now),
    Journal.setOperationState(operationId, ending.state, ending.error, now),
  );

export const failureOf = (operation: Journal.OperationRecord): Option.Option<string> =>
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

export const makeOperationTransitions = Effect.gen(function* () {
  const commits = yield* CommitCoordinator;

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

  const holdChanged = yield* PubSub.unbounded<Ids.UnitId>();

  const announceHolds = (units: ReadonlyArray<Ids.UnitId>) =>
    units.length === 0 ? Effect.void : Effect.asVoid(PubSub.publishAll(holdChanged, units));

  const unitsHeldBy = (operationId: Ids.OperationId) =>
    Holds.unitsOf(operationId).pipe(Effect.orElseSucceed((): ReadonlyArray<Ids.UnitId> => []));

  /** The only way to let go of an operation's locks: it answers the wake of the servers they held. */
  const releaseLocks = Effect.fnUntraced(function* (operationId: Ids.OperationId, now: number) {
    const sql = yield* WriteSql;
    const units = yield* Holds.unitsOf(operationId);
    const events = yield* Holds.restoredVolumes(operationId, now);
    yield* sql`DELETE FROM operation_lock WHERE operation_id = ${operationId}`;
    return { woken: announceHolds(units), events };
  });

  /** Commits for a step of the operation. */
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
            {
              _tag: "ReleaseLocks",
              standalone: operation.kind === "volume.backup",
              copied: Option.exists(Journal.currentStep(operation), captured),
            },
            now,
          );
          if (move._tag === "Stayed") return yield* Effect.die(move.reason);
          const { woken, events } = yield* releaseLocks(operationId, now);
          return {
            ...committed,
            events: [...(committed.events ?? []), ...events],
            hotUpdates: [woken],
          };
        }),
      );

  /** Changes the operation's state. One that ends lets go of its locks. */
  const transition = <E>(
    operationId: Ids.OperationId,
    event: Lifecycle.Event | ((current: Journal.OperationRecord) => Lifecycle.Event),
    change: (
      now: number,
      next: Lifecycle.State,
    ) => Effect.Effect<ReadonlyArray<Events.EventDraft> | void, E, Tx>,
  ) =>
    commit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const held = yield* unitsHeldBy(operationId);
        const current = yield* readOrDie(operationId);
        const signal = typeof event === "function" ? event(current) : event;
        const move = yield* Lifecycle.plan(current, signal, now);
        if (move._tag === "Stayed") return yield* Effect.die(move.reason);
        const written = yield* change(now, move.next);
        const done = yield* announced(operationId, now);
        yield* Lifecycle.check(done.result, move.next);
        const released =
          done.result.finishedAt === null
            ? { woken: announceHolds(held), events: [] }
            : yield* releaseLocks(operationId, now);
        return {
          ...done,
          events: [...(written ?? []), ...done.events, ...released.events],
          hotUpdates: [released.woken],
        };
      }),
    ).pipe(Effect.tap(logStopped), Effect.tap(countEnded));

  return { readOrDie, commitFor, transition, announced, unitsHeldBy, announceHolds, holdChanged };
});

export type OperationTransitions = Effect.Success<typeof makeOperationTransitions>;
