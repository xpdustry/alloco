import type { Events } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Lease from "#locks/Lease.ts";
import * as LockOrder from "#locks/LockOrder.ts";
import * as TxScope from "#locks/TxScope.ts";
import * as Metrics from "#observability/Metrics.ts";

import { CommitHooks } from "./CommitHooks.ts";
import {
  FailpointTriggered,
  mapSqlError,
  refineSqlError,
  StoreBusy,
  StoreError,
  StoreFull,
  type StoreFailure,
  type WithoutSqlError,
} from "./Errors.ts";
import * as EventPaths from "./EventPaths.ts";
import { Failpoints } from "./Failpoints.ts";
import * as Rows from "./Rows.ts";
import { WriteDb } from "./WriteDb.ts";

/** Return value of a commit body; applied to memory and subscribers only after SQLite commits. */
interface CommitOutcome<A> {
  readonly result: A;
  /** In-memory updates applied in order after commit, before releasing the commit lock. */
  readonly hotUpdates?: ReadonlyArray<Effect.Effect<void>> | undefined;
  readonly events?: ReadonlyArray<Events.EventDraft> | undefined;
}

export type CommitFailure = StoreFailure | FailpointTriggered;

export type CommitBody<A, E> = Effect.Effect<CommitOutcome<A>, E, SqlClient.SqlClient>;

interface Shape {
  /**
   * Runs `body` uninterruptibly in the single SQLite write transaction. `body` must be idempotent
   * across `SQLITE_BUSY` retries, must not nest commits, and only receives `SqlClient`.
   */
  readonly commit: <A, E>(
    body: CommitBody<A, E>,
  ) => Effect.Effect<A, WithoutSqlError<E> | CommitFailure>;
  /** Waits until no committed transaction has unpublished events, then runs `f` synchronously. */
  readonly whenPublished: <A>(f: () => A) => Effect.Effect<A>;
  /** Reason the store refused the last commit, cleared on the next successful commit. */
  readonly refusing: Effect.Effect<Option.Option<string>>;
}

export class CommitCoordinator extends Context.Service<CommitCoordinator, Shape>()(
  "alloco/store/CommitCoordinator",
) {}

const EventSeqRow = Schema.Struct({ event_seq: Schema.Int });

const isFull = Schema.is(StoreFull);
const isBusy = Schema.is(StoreBusy);
const isStoreError = Schema.is(StoreError);
const isFailpoint = Schema.is(FailpointTriggered);

const failureKindOf = (cause: Cause.Cause<unknown>): Metrics.CommitFailureKind | undefined => {
  if (Cause.hasDies(cause)) return "defect";
  const failure = Cause.findErrorOption(cause);
  if (Option.isNone(failure)) return undefined;
  const error = failure.value;
  if (isBusy(error)) return "busy";
  if (isFull(error)) return "full";
  if (isStoreError(error)) return "store_error";
  if (isFailpoint(error)) return "failpoint";
  // A domain error (not found, conflict, denied) rolling back its own transaction is the store working.
  return undefined;
};

const countFailure = (cause: Cause.Cause<unknown>) => {
  const kind = failureKindOf(cause);
  return kind === undefined ? Effect.void : Metrics.commitFailed(kind);
};

// Emit `rights.changed` first so SSE streams recheck permissions before reading subsequent events in the batch.
const isRightsChange = (event: Events.EventDraft) => event.type === "rights.changed";

const rightsFirst = (events: ReadonlyArray<Events.EventDraft>) => [
  ...Arr.filter(events, isRightsChange),
  ...Arr.filter(events, (event) => !isRightsChange(event)),
];

const make = Effect.gen(function* () {
  const writeDb = yield* WriteDb;
  const failpoints = yield* Failpoints;
  const hooks = yield* CommitHooks;
  const lock = yield* Lease.mutex(LockOrder.Locks.commit);
  /** Closed just before `COMMIT` and reopened after commit hooks publish events. */
  const publication = Latch.makeUnsafe(true);
  const sql = writeDb.sql;
  let refused: Option.Option<string> = Option.none();
  const noteRefusal = (error: unknown) =>
    Effect.sync(() => {
      if (isFull(error)) refused = Option.some("the disk is full");
      else if (isBusy(error)) refused = Option.some("another writer holds it");
      else if (isStoreError(error)) refused = Option.some(error.message);
    });

  const sequence = Effect.fn("CommitCoordinator.sequence")(function* (
    drafts: ReadonlyArray<Events.EventDraft>,
  ) {
    if (drafts.length === 0) return [];
    const stamped = yield* EventPaths.stamp(drafts).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    const { event_seq: endSeq } = yield* sql`
      UPDATE installation SET event_seq = event_seq + ${drafts.length}
      WHERE singleton = 1
      RETURNING event_seq
    `.pipe(Rows.one(EventSeqRow));
    const firstSeq = endSeq - drafts.length + 1;
    return Arr.map(stamped, (draft, index): Events.SequencedEvent => ({
      eventSeq: firstSeq + index,
      draft,
    }));
  });

  const run = Effect.fn("CommitCoordinator.run")(function* <A, E>(body: CommitBody<A, E>) {
    yield* failpoints.hit("beforeCommit");
    const committed = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const outcome = yield* body.pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            TxScope.insideWriteTx,
            refineSqlError("commit"),
          );
          const events = yield* sequence(rightsFirst(outcome.events ?? []));
          yield* failpoints.hit("beforeCommitFinish");
          yield* failpoints
            .hit("sqliteFull")
            .pipe(Effect.mapError(() => StoreFull.make({ operation: "commit" })));
          publication.closeUnsafe();
          return { outcome, events };
        }),
      )
      .pipe(
        Effect.mapError(mapSqlError("commit")),
        writeDb.retryBusy,
        Effect.tapError(noteRefusal),
      );
    refused = Option.none();
    yield* failpoints.hit("afterCommit");
    // Commit is already durable; log hot-update and hook defects without failing the caller or skipping subsequent hooks.
    yield* Effect.forEach(
      committed.outcome.hotUpdates ?? [],
      (update) =>
        update.pipe(
          Effect.catchCause((cause) => Effect.logError("a hot update failed after commit", cause)),
        ),
      { concurrency: 1, discard: true },
    ).pipe(
      Effect.ensuring(
        committed.events.length === 0
          ? Effect.void
          : hooks
              .onEvents(committed.events)
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logError("publishing a durable commit's events failed", cause),
                ),
              ),
      ),
      TxScope.outsideWriteTx,
    );
    return committed.outcome.result;
  });

  const whenPublished: Shape["whenPublished"] = (f) =>
    Effect.flatMap(publication.await, () =>
      Effect.suspend(() => (publication.isOpen() ? Effect.succeed(f()) : whenPublished(f))),
    );

  const commit: Shape["commit"] = (body) =>
    Effect.serviceOption(sql.transactionService).pipe(
      Effect.flatMap((open) =>
        Option.isSome(open)
          ? Effect.die("CommitCoordinator.commit was called from inside a commit body")
          : Effect.flatMap(Clock.currentTimeNanos, (asked) =>
              lock.use(() =>
                Metrics.since(Metrics.commitWait, asked).pipe(
                  Effect.andThen(run(body)),
                  Metrics.timed(Metrics.commitDuration),
                  Effect.tapCause(countFailure),
                  Effect.ensuring(publication.open),
                  Effect.uninterruptible,
                ),
              ),
            ),
      ),
    );

  return CommitCoordinator.of({
    commit,
    whenPublished,
    refusing: Effect.sync(() => refused),
  });
});

export const layer = Layer.effect(CommitCoordinator, make);
