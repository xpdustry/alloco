import type { Events } from "@alloco/contract";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as Metrics from "@alloco/core/observability/Metrics.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { Failpoints } from "./Failpoints.ts";
import * as Rows from "./Rows.ts";
import * as Sqlite from "./Sqlite.ts";
import {
  FailpointTriggered,
  mapSqlError,
  refineSqlError,
  StoreBusy,
  StoreError,
  type StoreFailure,
  StoreFull,
} from "./StoreErrors.ts";
import { WriteDb } from "./WriteDb.ts";
import { type Tx, provideSql } from "./WriteSql.ts";

export interface CommitOutcome<A> {
  readonly result: A;
  /** Changes to memory, applied in order once SQLite committed, before the next commit starts. */
  readonly hotUpdates?: ReadonlyArray<Effect.Effect<void>> | undefined;
  readonly events?: ReadonlyArray<Events.EventDraft> | undefined;
}

export type CommitFailure = StoreFailure | FailpointTriggered;

/** Runs again when SQLite was busy, so it must not change anything outside the transaction. */
export type CommitBody<A, E> = Effect.Effect<CommitOutcome<A>, E, Tx>;

const EventSeqRow = Schema.Struct({ event_seq: Schema.Int });

const isStoreFailure = Schema.is(Schema.Union([StoreBusy, StoreFull, StoreError]));
const isFailpoint = Schema.is(FailpointTriggered);

const FAILURES = { StoreBusy: "busy", StoreFull: "full", StoreError: "store_error" } as const;

/** Why the store refused, said to a person. */
const refusalOf = (error: StoreFailure) => {
  if (error._tag === "StoreFull") return "the disk is full";
  return error._tag === "StoreBusy" ? "another writer holds it" : error.message;
};

/** A domain error rolling back its own transaction is the store working, so it is not counted. */
const countFailure = (cause: Cause.Cause<unknown>) => {
  if (Cause.hasDies(cause)) return Metrics.commitFailed("defect");
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  if (isStoreFailure(error)) return Metrics.commitFailed(FAILURES[error._tag]);
  return isFailpoint(error) ? Metrics.commitFailed("failpoint") : Effect.void;
};

/** `rights.changed` first: a stream checks permissions again before it reads the rest. */
const rightsFirst = (events: ReadonlyArray<Events.EventDraft>) => [
  ...events.filter(({ type }) => type === "rights.changed"),
  ...events.filter(({ type }) => type !== "rights.changed"),
];

const make = Effect.gen(function* () {
  const { sql } = yield* WriteDb;
  const hit = yield* Failpoints;
  const bus = yield* EventBus;
  const lock = yield* Lease.mutex(LockOrder.Locks.commit);
  const inTransaction = provideSql(sql);
  let refused = Option.none<string>();

  const sequence = Effect.fn("CommitCoordinator.sequence")(function* (
    drafts: ReadonlyArray<Events.EventDraft>,
  ) {
    if (drafts.length === 0) return [];
    const { event_seq: last } = yield* sql`
      UPDATE installation SET event_seq = event_seq + ${drafts.length}
      WHERE singleton = 1
      RETURNING event_seq
    `.pipe(Rows.one(EventSeqRow));
    return Arr.map(drafts, (draft, index): Events.SequencedEvent => ({
      eventSeq: last - drafts.length + 1 + index,
      draft,
    }));
  });

  /** After `COMMIT` nothing can fail the caller: the change is durable. */
  const logged = (what: string) =>
    Effect.catchCause((cause: Cause.Cause<never>) => Effect.logError(what, cause));

  const run = Effect.fn("CommitCoordinator.run")(function* <A, E>(body: CommitBody<A, E>) {
    yield* hit("beforeCommit");
    const { outcome, events } = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const outcome = yield* body.pipe(
            inTransaction,
            TxScope.insideWriteTx,
            refineSqlError("commit"),
          );
          const events = yield* sequence(rightsFirst(outcome.events ?? []));
          yield* hit("beforeCommitFinish");
          yield* Effect.mapError(hit("sqliteFull"), () => StoreFull.make({ operation: "commit" }));
          return { outcome, events };
        }),
      )
      .pipe(
        Effect.mapError(mapSqlError("commit")),
        Sqlite.retryBusy,
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (isStoreFailure(error)) refused = Option.some(refusalOf(error));
          }),
        ),
      );
    refused = Option.none();
    yield* hit("afterCommit");
    yield* Effect.forEach(outcome.hotUpdates ?? [], logged("a hot update failed after commit"), {
      concurrency: 1,
      discard: true,
    }).pipe(
      Effect.andThen(events.length === 0 ? Effect.void : bus.publish(events)),
      logged("publishing a durable commit's events failed"),
      TxScope.outsideWriteTx,
    );
    return outcome.result;
  });

  /** Runs `body` in the one write transaction, to its end even if the caller is interrupted. */
  const commit = Effect.fnUntraced(function* <A, E>(body: CommitBody<A, E>) {
    const open = yield* Effect.serviceOption(sql.transactionService);
    if (Option.isSome(open)) {
      return yield* Effect.die("CommitCoordinator.commit was called from inside a commit body");
    }
    const asked = yield* Clock.currentTimeNanos;
    return yield* lock.use(
      Metrics.since(Metrics.commitWait, asked).pipe(
        Effect.andThen(run(body)),
        Metrics.timed(Metrics.commitDuration),
        Effect.tapCause(countFailure),
        Effect.uninterruptible,
      ),
    );
  });

  return {
    commit,
    /** Why the store refused the last commit, until one lands. */
    refusing: Effect.sync(() => refused),
  };
});

export class CommitCoordinator extends Context.Service<CommitCoordinator>()(
  "alloco/store/CommitCoordinator",
  { make },
) {}

export const layer = Layer.effect(CommitCoordinator, make);
