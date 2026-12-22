import { Events, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";

export type MetricsEvent = typeof Events.UnitMetricsEvent.Type;
export type UpdatingEvent = typeof Events.NodeUpdatingEvent.Type;

/**
 * Subscriber signal. `overflow` terminates the subscription; the client must resync from a fresh
 * snapshot. Both a reset and an overflow carry the ring's head as `resumeSeq`: a client resuming
 * there after resyncing replays nothing it already refetched, rather than the same backlog again.
 */
export type Signal =
  | {
      readonly _tag: "event";
      readonly event: Events.CommittedEvent;
      /** The sequence of its commit's first event: the same for every event of one commit. */
      readonly commit: number;
    }
  | { readonly _tag: "metrics"; readonly event: MetricsEvent }
  | { readonly _tag: "updating"; readonly event: UpdatingEvent }
  | {
      readonly _tag: "reset";
      readonly reason: Exclude<Events.ResetReason, "overflow">;
      readonly resumeSeq: number;
    }
  | { readonly _tag: "overflow"; readonly resumeSeq: number };

export interface Options {
  readonly maxEvents?: number | undefined;
  readonly retentionMs?: number | undefined;
  readonly subscriberBuffer?: number | undefined;
}

const DEFAULT_MAX_EVENTS = 10_000;
export const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SUBSCRIBER_BUFFER = 1024;

interface Shape {
  /** Unique ID for this process's ring; cursors from other boots trigger a reset. */
  readonly bootEpoch: string;
  /** Appends one commit's events in order and delivers them to subscribers without blocking. */
  readonly publish: (events: ReadonlyArray<Events.SequencedEvent>) => Effect.Effect<void>;
  /** Broadcasts a metrics sample to live subscribers without storing it in the ring or overflowing full buffers. */
  readonly publishMetrics: (event: MetricsEvent) => Effect.Effect<void>;
  /**
   * Tells every subscriber the node is about to stop for an update or restart, and every later one
   * too: this process never takes it back, it ends.
   */
  readonly announceUpdating: (event: UpdatingEvent) => Effect.Effect<void>;
  /** Replays ring events after the cursor and continues live with no gap or duplicates; starts live if no cursor is given. */
  readonly subscribe: (request: {
    readonly lastEventId?: string | undefined;
    readonly after?: string | undefined;
  }) => Effect.Effect<Queue.Dequeue<Signal, Cause.Done>, never, Scope.Scope>;
  readonly subscriberCount: Effect.Effect<number>;
}

export class EventBus extends Context.Service<EventBus, Shape>()("alloco/events/EventBus") {}

interface Entry {
  readonly eventSeq: number;
  readonly commit: number;
  readonly publishedAt: number;
  readonly event: Events.CommittedEvent;
}

interface Subscriber {
  readonly queue: Queue.Queue<Signal, Cause.Done>;
  /** Last event sequence delivered to or snapshotted by this subscriber. */
  afterSeq: number;
  open: boolean;
}

type Start =
  | { readonly _tag: "live" }
  | { readonly _tag: "replay"; readonly afterSeq: number }
  | { readonly _tag: "reset"; readonly reason: Exclude<Events.ResetReason, "overflow"> };

const startOf = (
  request: { readonly lastEventId?: string | undefined; readonly after?: string | undefined },
  bootEpoch: string,
  evictedThrough: number,
): Start => {
  const cursor = Events.resolveCursor(request);
  if (cursor === undefined) {
    return { _tag: "live" };
  }
  const position = Events.parseCursor(cursor);
  if (position === undefined) {
    return { _tag: "reset", reason: "malformed_cursor" };
  }
  if (position.bootEpoch !== bootEpoch) {
    return { _tag: "reset", reason: "boot_epoch_mismatch" };
  }
  return position.eventSeq < evictedThrough
    ? { _tag: "reset", reason: "evicted" }
    : { _tag: "replay", afterSeq: position.eventSeq };
};

const make = Effect.fn("EventBus.make")(function* (options: Options = {}) {
  const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
  const retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
  const buffer = options.subscriberBuffer ?? DEFAULT_SUBSCRIBER_BUFFER;
  const bootEpoch = yield* Ids.unprefixed();

  // Single-threaded JS execution makes each synchronous block below atomic.
  const ring: Array<Entry> = [];
  /** Highest event sequence evicted from the ring (sequences start at 1). */
  let evictedThrough = 0;
  const subscribers = new Set<Subscriber>();
  let updating: UpdatingEvent | undefined;

  const evict = (now: number) => {
    const expired = Arr.takeWhile(ring, (entry) => entry.publishedAt + retentionMs <= now).length;
    const dropped = Math.max(expired, ring.length - maxEvents);
    if (dropped <= 0) return;
    evictedThrough = ring[dropped - 1]?.eventSeq ?? evictedThrough;
    // In place: once full, every commit evicts, and a copy would churn the whole ring each time.
    ring.splice(0, dropped);
  };

  const head = () => ring.at(-1)?.eventSeq ?? evictedThrough;

  const overflow = (subscriber: Subscriber) => {
    subscriber.open = false;
    subscribers.delete(subscriber);
    Queue.offerUnsafe(subscriber.queue, { _tag: "overflow", resumeSeq: head() });
    Queue.endUnsafe(subscriber.queue);
  };

  // Queue capacity is `buffer + 1` so the terminal `overflow` signal always fits.
  const deliver = (subscriber: Subscriber, entry: Entry) => {
    if (!subscriber.open || entry.eventSeq <= subscriber.afterSeq) return;
    if (Queue.sizeUnsafe(subscriber.queue) >= buffer) {
      overflow(subscriber);
      return;
    }
    subscriber.afterSeq = entry.eventSeq;
    Queue.offerUnsafe(subscriber.queue, {
      _tag: "event",
      event: entry.event,
      commit: entry.commit,
    });
  };

  const publish: Shape["publish"] = (events) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      const commit = events[0]?.eventSeq ?? 0;
      for (const { draft, eventSeq } of events) {
        const entry: Entry = {
          eventSeq,
          commit,
          publishedAt: now,
          event: { ...draft, id: Events.formatCursor(bootEpoch, eventSeq) },
        };
        ring.push(entry);
        for (const subscriber of subscribers) {
          deliver(subscriber, entry);
        }
      }
      evict(now);
    });

  // Cap metrics at half the subscriber buffer to reserve room for committed events.
  const publishMetrics: Shape["publishMetrics"] = (event) =>
    Effect.sync(() => {
      for (const subscriber of subscribers) {
        if (subscriber.open && Queue.sizeUnsafe(subscriber.queue) < buffer / 2) {
          Queue.offerUnsafe(subscriber.queue, { _tag: "metrics", event });
        }
      }
    });

  // Never dropped for a full buffer: it is one signal, and the one a panel most needs before the drop.
  const announceUpdating: Shape["announceUpdating"] = (event) =>
    Effect.sync(() => {
      updating = event;
      for (const subscriber of subscribers) {
        if (subscriber.open) Queue.offerUnsafe(subscriber.queue, { _tag: "updating", event });
      }
    });

  const subscribe: Shape["subscribe"] = Effect.fn("EventBus.subscribe")(function* (request) {
    const queue = yield* Queue.make<Signal, Cause.Done>({
      capacity: buffer + 1,
      strategy: "dropping",
    });
    const now = yield* Clock.currentTimeMillis;
    const subscriber = yield* Effect.acquireRelease(
      Effect.sync(() => {
        evict(now);
        const start = startOf(request, bootEpoch, evictedThrough);
        const subscriber: Subscriber = {
          queue,
          afterSeq: start._tag === "replay" ? start.afterSeq : head(),
          open: true,
        };
        if (start._tag === "reset") {
          Queue.offerUnsafe(queue, { ...start, resumeSeq: subscriber.afterSeq });
        }
        if (updating !== undefined) Queue.offerUnsafe(queue, { _tag: "updating", event: updating });
        for (const entry of start._tag === "replay" ? ring : []) {
          deliver(subscriber, entry);
        }
        if (subscriber.open) {
          subscribers.add(subscriber);
        }
        return subscriber;
      }),
      (subscriber) =>
        Effect.sync(() => {
          subscribers.delete(subscriber);
          Queue.endUnsafe(subscriber.queue);
        }),
    );
    return Queue.asDequeue(subscriber.queue);
  });

  return EventBus.of({
    bootEpoch,
    publish,
    publishMetrics,
    announceUpdating,
    subscribe,
    subscriberCount: Effect.sync(() => subscribers.size),
  });
});

export const layer = (options?: Options) => Layer.effect(EventBus, make(options));
