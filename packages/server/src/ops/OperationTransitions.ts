import { type Events, Ids } from "@alloco/contract";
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
import type { SqlError } from "effect/sql";

import { CommitCoordinator } from "#store/Commit.ts";
import { StoreFull, NotFound } from "#store/StoreErrors.ts";
import type { Tx } from "#store/WriteSql.ts";

import * as Holds from "./Holds.ts";
import * as Journal from "./Journal.ts";
import * as Locks from "./Locks.ts";
import * as StepDefinitions from "./StepDefinitions.ts";

/** Retry backoff while the disk is full: 200 ms, doubling, capped at 30 s. */
const storageBackoff = Schedule.exponential("200 millis").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

const isStoreFull = Schema.is(StoreFull);

export const notFound = (operationId: Ids.OperationId) => () =>
  NotFound.make({ resource: operationId });

export const stateDone = (operationId: Ids.OperationId, now: number) =>
  Effect.all(
    [
      Locks.releaseForOperation(operationId),
      Journal.setOperationState(operationId, "done", null, now),
    ],
    { concurrency: 1, discard: true },
  );

export interface Ending {
  readonly state: "cancelled" | "failed";
  readonly error: string | null;
}

export const stateEnded = (operationId: Ids.OperationId, ending: Ending, now: number) =>
  Effect.all(
    [
      Locks.releaseForOperation(operationId),
      Journal.cancelOpenSteps(operationId, now),
      Journal.setOperationState(operationId, ending.state, ending.error, now),
    ],
    { concurrency: 1, discard: true },
  );

export const failureOf = (operation: Journal.OperationRecord): Option.Option<string> =>
  Option.map(
    Arr.findFirst(operation.steps, (step) => step.state === "failed"),
    (step) => step.checkpoint.failure ?? operation.error ?? "the step failed",
  );

/**
 * Returns true once termination is irreversible in the journal (a step is `cancelled` or `failed`
 * on an open operation), allowing crash recovery to finish abandoning without re-running steps.
 */
export const endDecided = (operation: Journal.OperationRecord) =>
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

  const commit: StepDefinitions.StepCommit = <A, E>(body: StepDefinitions.StepBody<A, never, E>) =>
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
    change: (now: number) => Effect.Effect<ReadonlyArray<Events.EventDraft> | void, E, Tx>,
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

  return { readOrDie, commit, transition, announced, unitsHeldBy, announceHolds, holdChanged };
});

export type OperationTransitions = Effect.Success<typeof makeOperationTransitions>;
