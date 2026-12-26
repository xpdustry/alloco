import { Ids, Events } from "@alloco/contract";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import type { Tx } from "#store/WriteSql.ts";

import * as Decisions from "./Decisions.ts";
import * as ReconcileRows from "./ReconcileRows.ts";
import * as StartQueue from "./StartQueue.ts";
import * as Supervision from "./Supervision.ts";
import { type Activity, type UnitView, viewOf } from "./UnitViews.ts";

export type LockedUnit<S> = Lease.Locked<typeof LockOrder.Locks.unit, Ids.UnitId, S>;

export const SYSTEM = "system";

const STORE_REFUSING = "Can't save changes: storage is refusing writes.";

export const now = Clock.clockWith((clock) =>
  Effect.sync((): Decisions.Now => ({
    wall: clock.currentTimeMillisUnsafe(),
    mono: Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n),
  })),
);

/** In monotonic milliseconds; `until` is `null` while the container is still paused. */
interface Pause {
  readonly since: number;
  readonly until: number | null;
}

interface ReconcilerStateDependencies {
  readonly wake: (unitId: Ids.UnitId) => Effect.Effect<void>;
}

export const makeReconcilerState = Effect.fnUntraced(function* ({
  wake,
}: ReconcilerStateDependencies) {
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;

  const activity = yield* PubSub.unbounded<Activity>();

  const views = yield* SubscriptionRef.make<ReadonlyMap<Ids.UnitId, UnitView>>(new Map());

  const memories = new Map<Ids.UnitId, Supervision.Memory>();

  /** Units whose start has attached the console but not yet recorded the run. */
  const starting = new Set<Ids.UnitId>();

  /** The cause shown on a unit's view while the store refuses the pass's writes. */
  const refusing = new Map<Ids.UnitId, string>();

  const failures = new Map<Ids.UnitId, number>();

  /** The units `whilePaused` holds, until each unready run is given the time it lost back. */
  const pauses = new Map<Ids.UnitId, Pause>();

  const startedBy = new Map<Ids.UnitId, string>();

  /** Pre-allocated run ID for an admitted manual start, consumed by its launch. */
  const admittedRuns = new Map<Ids.UnitId, Ids.RunId>();

  /** Events read since the unit's last pass, reported after the next pass runs. */
  const unseen = new Map<Ids.UnitId, Array<Activity>>();

  const wakes = new Map<Ids.UnitId, Queue.Queue<void>>();

  /** When each unit's next timer-driven pass is due, in monotonic milliseconds. */
  const timers = new Map<Ids.UnitId, number>();

  const engineNow = yield* Ref.make<Omit<Decisions.Engine, "recovering">>({
    bootedAt: null,
    watchedSince: null,
  });

  const unitLocks = Lease.keyed(LockOrder.Locks.unit);

  const queue = yield* StartQueue.make({
    memories,
    wake: (unitId) => wake(unitId),
    mono: Effect.map(now, (clock) => clock.mono),
  });

  const owed: { units: Set<Ids.UnitId> | null } = { units: null };

  const tell = (entry: Activity) => Effect.asVoid(PubSub.publish(activity, entry));

  const memoryOf = (unitId: Ids.UnitId) => memories.get(unitId) ?? Supervision.EMPTY;

  const startOf: ReconcileRows.StartOf = (unitId) => ({
    readyBy: memoryOf(unitId).readyBy,
    pausedSince: pauses.get(unitId)?.since ?? null,
  });

  const putView = (unitId: Ids.UnitId, row: ReconcileRows.ViewRow | undefined) =>
    SubscriptionRef.update(views, (current) => {
      const next = new Map(current);
      if (row === undefined) next.delete(unitId);
      else next.set(unitId, viewOf(row, starting.has(unitId), refusing.get(unitId)));
      return next;
    });

  /** Re-reads the unit's view; if the store cannot be read, keeps the last one. */
  const refreshView = (unitId: Ids.UnitId) =>
    readDb.read(ReconcileRows.viewRows(unitId)).pipe(
      Effect.flatMap((rows) => putView(unitId, rows[0])),
      Effect.ignore,
    );

  const refreshAll = Effect.flatMap(readDb.read(ReconcileRows.viewRows()), (rows) =>
    SubscriptionRef.set(
      views,
      new Map(
        Arr.map(rows, (row) => [row.id, viewOf(row, starting.has(row.id), refusing.get(row.id))]),
      ),
    ),
  );

  const addUnseen = Effect.flatMap(readDb.read(ReconcileRows.viewRows()), (rows) =>
    SubscriptionRef.update(views, (known) => {
      const unseen = Arr.filter(rows, (row) => !known.has(row.id));
      if (unseen.length === 0) return known;
      const added = new Map(known);
      for (const row of unseen) {
        added.set(row.id, viewOf(row, starting.has(row.id), refusing.get(row.id)));
      }
      return added;
    }),
  );

  const wakeQueue = Effect.fnUntraced(function* (unitId: Ids.UnitId) {
    const existing = wakes.get(unitId);
    if (existing !== undefined) return existing;
    const made = yield* Queue.sliding<void>(1);
    const raced = wakes.get(unitId);
    if (raced !== undefined) return raced;
    wakes.set(unitId, made);
    return made;
  });

  const arm = (unitId: Ids.UnitId, at: number | null) =>
    Effect.sync(() => {
      if (at === null) timers.delete(unitId);
      else timers.set(unitId, at);
    });

  /** Takes the events that woke the unit so far; the returned effect reports them at most once. */
  const takeUnseen = (unitId: Ids.UnitId) => {
    const read = unseen.get(unitId) ?? [];
    unseen.delete(unitId);
    let told = false;
    return Effect.suspend(() => {
      if (told) return Effect.void;
      told = true;
      return Effect.forEach(read, tell, { concurrency: 1, discard: true });
    });
  };

  const forget = (unitId: Ids.UnitId) =>
    Effect.andThen(
      Effect.sync(() => {
        memories.delete(unitId);
        timers.delete(unitId);
        starting.delete(unitId);
        refusing.delete(unitId);
        failures.delete(unitId);
        pauses.delete(unitId);
        startedBy.delete(unitId);
        admittedRuns.delete(unitId);
        wakes.delete(unitId);
        owed.units?.delete(unitId);
      }),
      Effect.andThen(putView(unitId, undefined), queue.passed(unitId)),
    );

  /** The store refused the write: take no engine action and show why on the view. */
  const refused = (unitId: Ids.UnitId) =>
    Effect.andThen(
      Effect.sync(() => refusing.set(unitId, STORE_REFUSING)),
      refreshView(unitId),
    );

  /** Commits `body` and its events, then refreshes the view; a store refusal shows on the view. */
  const recordFor = <E>(
    unitId: Ids.UnitId,
    body: Effect.Effect<ReadonlyArray<Events.EventDraft>, E, Tx>,
  ) =>
    commits.commit(Effect.map(body, (events) => ({ result: undefined, events }))).pipe(
      Effect.tapError(() => refused(unitId)),
      Effect.andThen(
        Effect.suspend(() => {
          refusing.delete(unitId);
          return refreshView(unitId);
        }),
      ),
    );

  /** Wakes units waiting on dependencies, since a unit that now runs may unblock them. */
  const wakeWaiting = Effect.flatMap(SubscriptionRef.get(views), (current) =>
    Effect.forEach(
      Arr.filter(Array.from(current.values()), (unit) => unit.state === "waiting"),
      (unit) => wake(unit.unitId),
      { concurrency: 1, discard: true },
    ),
  );

  return {
    tell,
    memories,
    memoryOf,
    startOf,
    pauses,
    admittedRuns,
    startedBy,
    recordFor,
    wakeWaiting,
    starting,
    refreshView,
    takeUnseen,
    forget,
    engineNow,
    owed,
    unitLocks,
    failures,
    arm,
    queue,
    wakeQueue,
    timers,
    views,
    unseen,
    refreshAll,
    addUnseen,
    activity,
  };
});

export type ReconcilerState = Effect.Success<ReturnType<typeof makeReconcilerState>>;
