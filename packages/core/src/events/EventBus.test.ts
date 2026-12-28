import { Events, Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as EventBus from "./EventBus.ts";

type Subscription = Queue.Dequeue<EventBus.Signal, Cause.Done>;

const sequenced = (eventSeq: number): Events.SequencedEvent => ({
  eventSeq,
  draft: {
    type: eventSeq % 5 === 0 ? "rights.changed" : "resource.deleted",
    at: DateTime.makeUnsafe(0),
    scope: "node",
    resourceId: `unt_${eventSeq}`,
    revision: null,
    data: {},
  },
});

const range = (from: number, to: number) => Arr.map(Arr.range(from, to), sequenced);

/** What a subscriber holds right now, without waiting for more: sequences, or the signal itself. */
const drain = (queue: Subscription) =>
  Effect.map(Queue.clear(queue), (signals) =>
    Arr.map(signals, (signal) =>
      signal._tag === "event" ? Events.parseCursor(signal.event.id)?.eventSeq : signal,
    ),
  );

const drainAll = (queues: ReadonlyArray<Subscription>) =>
  Effect.forEach(queues, drain, { concurrency: 1 });

/** Runs `effect` against a ring of its own. */
const bus =
  (options?: EventBus.Options) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    EventBus.layer(options).pipe(
      Layer.build,
      Effect.flatMap((context) => Effect.provideContext(effect, context)),
      Effect.scoped,
    );

describe("core/events/EventBus", () => {
  it.effect("mints a boot epoch of its own and ids events with it", () =>
    Effect.gen(function* () {
      const other = yield* EventBus.EventBus.pipe(bus());
      const events = yield* EventBus.EventBus;
      const live = yield* events.subscribe({});
      yield* events.publish(range(1, 2));
      const signal = yield* Queue.take(live);

      assert.notStrictEqual(events.bootEpoch, other.bootEpoch);
      assert.deepStrictEqual(signal, {
        _tag: "event",
        event: { ...sequenced(1).draft, id: `${events.bootEpoch}:1` },
        commit: 1,
      });
    }).pipe(bus()),
  );

  it.effect("replays after the cursor, Last-Event-ID before ?after=", () =>
    Effect.gen(function* () {
      const events = yield* EventBus.EventBus;
      const at = (eventSeq: number) => Events.formatCursor(events.bootEpoch, eventSeq);
      yield* events.publish(range(1, 6));

      const fromAfter = yield* events.subscribe({ after: at(4) });
      const reconnect = yield* events.subscribe({ lastEventId: at(5), after: at(1) });
      const emptyHeader = yield* events.subscribe({ lastEventId: "", after: at(3) });
      const live = yield* events.subscribe({});
      const caughtUp = yield* events.subscribe({ after: at(6) });
      const all = [fromAfter, reconnect, emptyHeader, live, caughtUp];

      const replayed = yield* drainAll(all);
      yield* events.publish(range(7, 7));
      const then = yield* drainAll(all);

      assert.deepStrictEqual(replayed, [[5, 6], [6], [4, 5, 6], [], []]);
      assert.deepStrictEqual(then, [[7], [7], [7], [7], [7]]);
    }).pipe(bus()),
  );

  it.effect("hands over from replay to live without a gap or a repeat", () =>
    Effect.gen(function* () {
      const events = yield* EventBus.EventBus;
      const total = 400;
      const cursors = [0, 0, 50, 120, 121, 300];
      const publisher = yield* Effect.forEach(
        range(1, total),
        (event) => Effect.andThen(events.publish([event]), Effect.yieldNow),
        { concurrency: 1, discard: true },
      ).pipe(Effect.forkChild);

      // Each subscriber joins while the publisher is somewhere around its cursor.
      const subscribers = yield* Effect.forEach(
        cursors,
        (after) =>
          Effect.forEach(Arr.range(1, after), () => Effect.yieldNow, {
            concurrency: 1,
            discard: true,
          }).pipe(
            Effect.andThen(
              events.subscribe({ after: Events.formatCursor(events.bootEpoch, after) }),
            ),
          ),
        { concurrency: "unbounded" },
      );
      yield* Fiber.join(publisher);
      const received = yield* drainAll(subscribers);

      assert.deepStrictEqual(
        received,
        Arr.map(cursors, (after) => Arr.range(after + 1, total)),
      );
    }).pipe(bus()),
  );

  it.effect("skips events a snapshot already holds, when the ring is behind the cursor", () =>
    Effect.gen(function* () {
      const events = yield* EventBus.EventBus;
      yield* events.publish(range(1, 2));
      const ahead = yield* events.subscribe({
        after: Events.formatCursor(events.bootEpoch, 4),
      });
      yield* events.publish(range(3, 5));
      const received = yield* drain(ahead);
      assert.deepStrictEqual(received, [5]);
    }).pipe(bus()),
  );

  it.effect("resets a cursor from another boot or one it cannot read, then goes live", () =>
    Effect.gen(function* () {
      const events = yield* EventBus.EventBus;
      yield* events.publish(range(1, 3));

      const otherBoot = yield* events.subscribe({ after: "01hzzzzzzzzzzzzzzzzzzzzzzz:2" });
      const malformed = yield* events.subscribe({
        lastEventId: "not a cursor",
        after: Events.formatCursor(events.bootEpoch, 1),
      });
      const first = yield* drainAll([otherBoot, malformed]);
      yield* events.publish(range(4, 4));
      const then = yield* drainAll([otherBoot, malformed]);

      assert.deepStrictEqual(first, [
        [{ _tag: "reset", reason: "boot_epoch_mismatch", resumeSeq: 3 }],
        [{ _tag: "reset", reason: "malformed_cursor", resumeSeq: 3 }],
      ]);
      assert.deepStrictEqual(then, [[4], [4]]);
    }).pipe(bus()),
  );

  it.effect("resets a cursor the ring's capacity has evicted", () =>
    Effect.gen(function* () {
      const events = yield* EventBus.EventBus;
      const at = (eventSeq: number) => Events.formatCursor(events.bootEpoch, eventSeq);
      yield* events.publish(range(1, 3));
      const beforeEviction = yield* events.subscribe({ after: at(0) });
      const whole = yield* drain(beforeEviction);

      yield* events.publish(range(4, 5));
      const evicted = yield* events.subscribe({ after: at(1) });
      const oldestHeld = yield* events.subscribe({ after: at(2) });
      const received = yield* drainAll([evicted, oldestHeld]);

      assert.deepStrictEqual(whole, [1, 2, 3]);
      assert.deepStrictEqual(received, [
        [{ _tag: "reset", reason: "evicted", resumeSeq: 5 }],
        [3, 4, 5],
      ]);
    }).pipe(bus({ maxEvents: 3 })),
  );

  it.effect("resets a cursor older than 24 hours of retention", () =>
    Effect.gen(function* () {
      const events = yield* EventBus.EventBus;
      const at = (eventSeq: number) => Events.formatCursor(events.bootEpoch, eventSeq);
      const halfDay = EventBus.RETENTION_MS / 2;
      yield* events.publish(range(1, 2));
      yield* TestClock.adjust(halfDay);
      yield* events.publish(range(3, 4));

      yield* TestClock.adjust(halfDay - 1);
      const inTime = yield* events.subscribe({ after: at(0) });
      const justBefore = yield* drain(inTime);

      yield* TestClock.adjust(1);
      const tooOld = yield* events.subscribe({ after: at(1) });
      const stillHeld = yield* events.subscribe({ after: at(2) });
      const atOneDay = yield* drainAll([tooOld, stillHeld]);

      yield* TestClock.adjust(halfDay);
      const afterAll = yield* events.subscribe({ after: at(3) });
      const atHead = yield* events.subscribe({ after: at(4) });
      const later = yield* drainAll([afterAll, atHead]);

      assert.deepStrictEqual(justBefore, [1, 2, 3, 4]);
      assert.deepStrictEqual(atOneDay, [
        [{ _tag: "reset", reason: "evicted", resumeSeq: 4 }],
        [3, 4],
      ]);
      assert.deepStrictEqual(later, [[{ _tag: "reset", reason: "evicted", resumeSeq: 4 }], []]);
    }).pipe(bus()),
  );

  it.effect("never waits for a slow subscriber: it overflows and ends instead", () =>
    Effect.gen(function* () {
      const events = yield* EventBus.EventBus;
      const slow = yield* events.subscribe({});
      const reader = yield* events.subscribe({});

      yield* events.publish(range(1, 2));
      const readFirst = yield* drain(reader);
      yield* events.publish(range(3, 6));
      const readNext = yield* drain(reader);
      const backlog = yield* drain(slow);
      const ended = yield* Effect.flip(Queue.take(slow));

      yield* events.publish(range(7, 7));
      const readLast = yield* drain(reader);
      const longReplay = yield* events.subscribe({
        after: Events.formatCursor(events.bootEpoch, 0),
      });
      const replayed = yield* drain(longReplay);
      // Resuming where the overflow points replays nothing twice: it goes live from the head.
      const resumed = yield* events.subscribe({
        lastEventId: Events.formatCursor(events.bootEpoch, 7),
      });
      yield* events.publish(range(8, 8));
      const afterResume = yield* drain(resumed);

      assert.deepStrictEqual([readFirst, readNext, readLast], [[1, 2], [3, 4, 5, 6], [7]]);
      assert.deepStrictEqual(backlog, [1, 2, 3, 4, { _tag: "overflow", resumeSeq: 5 }]);
      assert.strictEqual(ended._tag, "Done");
      assert.deepStrictEqual(replayed, [1, 2, 3, 4, { _tag: "overflow", resumeSeq: 7 }]);
      assert.deepStrictEqual(afterResume, [8]);
    }).pipe(bus({ subscriberBuffer: 4 })),
  );

  it.effect("streams metrics live only: no ring, no cursor, dropped rather than overflowing", () =>
    Effect.gen(function* () {
      const events = yield* EventBus.EventBus;
      const sample = (cpuCores: number): EventBus.MetricsEvent => ({
        type: "unit.metrics",
        scope: "unit:unt_01hzzzzzzzzzzzzzzzzzzzzzzz",
        resourceId: Ids.UnitId.make("unt_01hzzzzzzzzzzzzzzzzzzzzzzz"),
        data: {
          runId: Ids.RunId.make("run_01hzzzzzzzzzzzzzzzzzzzzzzz"),
          sampledAt: DateTime.makeUnsafe(0),
          intervalMs: 2000,
          cpuCores,
          memoryBytes: 1,
          rxBytesTotal: 0,
          txBytesTotal: 0,
          readBytesTotal: 0,
          writtenBytesTotal: 0,
        },
      });
      const live = yield* events.subscribe({});
      const busy = yield* events.subscribe({});
      yield* events.publish(range(1, 1));
      yield* events.publishMetrics(sample(1));
      yield* events.publish(range(2, 2));
      const received = yield* drain(live);

      const replay = yield* events.subscribe({ after: Events.formatCursor(events.bootEpoch, 0) });
      const replayed = yield* drain(replay);

      yield* Effect.forEach(Arr.range(1, 6), (n) => events.publishMetrics(sample(n)), {
        concurrency: 1,
        discard: true,
      });
      yield* events.publish(range(3, 4));
      const backlog = yield* drain(busy);

      assert.deepStrictEqual(received, [1, { _tag: "metrics", event: sample(1) }, 2]);
      assert.deepStrictEqual(replayed, [1, 2]);
      assert.deepStrictEqual(backlog, [
        1,
        { _tag: "metrics", event: sample(1) },
        2,
        { _tag: "metrics", event: sample(1) },
        3,
        4,
      ]);
    }).pipe(bus({ subscriberBuffer: 8 })),
  );

  it.effect("tells every subscriber of an update, and every later one, as the node stops", () =>
    Effect.gen(function* () {
      const events = yield* EventBus.EventBus;
      const updating: EventBus.UpdatingEvent = {
        type: "node.updating",
        data: { kind: "update" },
      };
      const before = yield* events.subscribe({});
      yield* events.publish(range(1, 1));
      yield* events.announceUpdating(updating);
      // A panel reconnecting to this node before it stops, from a stale cursor or none.
      const late = yield* events.subscribe({ after: "elsewhere:3" });
      const fresh = yield* events.subscribe({});
      const signal: EventBus.Signal = { _tag: "updating", event: updating };
      const heard = yield* drain(before);
      const [reset, ...rest] = yield* drain(late);
      const opened = yield* drain(fresh);
      assert.deepStrictEqual(heard, [1, signal]);
      assert.deepInclude(reset, { _tag: "reset" });
      assert.deepStrictEqual(rest, [signal]);
      assert.deepStrictEqual(opened, [signal]);
      const retry: EventBus.UpdatingEvent = { type: "node.updating", data: { kind: "restart" } };
      yield* events.announceUpdating(retry);
      const again = yield* drain(before);
      const reconnected = yield* Effect.flatMap(events.subscribe({}), drain);
      assert.deepStrictEqual(again, [{ _tag: "updating", event: retry }]);
      assert.deepStrictEqual(reconnected, again);
    }).pipe(bus()),
  );

  it.effect("reserves both the update notice and the overflow reset for a full subscriber", () =>
    Effect.gen(function* () {
      const events = yield* EventBus.EventBus;
      const updating: EventBus.UpdatingEvent = {
        type: "node.updating",
        data: { kind: "restart" },
      };
      const slow = yield* events.subscribe({});
      yield* events.publish(range(1, 1));
      yield* events.announceUpdating(updating);
      yield* events.announceUpdating(updating);
      yield* events.publish(range(2, 2));
      const heard = yield* drain(slow);
      const count = yield* events.subscriberCount;
      assert.deepStrictEqual(heard, [
        1,
        { _tag: "updating", event: updating },
        { _tag: "overflow", resumeSeq: 2 },
      ]);
      assert.strictEqual(count, 0);
    }).pipe(bus({ subscriberBuffer: 1 })),
  );

  it.effect("stops delivering to a subscriber whose scope closed", () =>
    Effect.gen(function* () {
      const events = yield* EventBus.EventBus;
      const closed = yield* Effect.scoped(events.subscribe({}));
      yield* events.publish(range(1, 1));
      const ended = yield* Effect.flip(Queue.take(closed));
      assert.strictEqual(ended._tag, "Done");
    }).pipe(bus()),
  );
});
