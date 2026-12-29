import { Events, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

export type MetricsEvent = typeof Events.UnitMetricsEvent.Type;
export type UpdatingEvent = typeof Events.NodeUpdatingEvent.Type;

type ResetReason = Exclude<Events.ResetReason, "overflow">;

/**
 * What a subscriber hears. After a `reset` or an `overflow`, which ends the subscription, it
 * refetches and resumes at `resumeSeq`, the ring's head.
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
  | { readonly _tag: "reset"; readonly reason: ResetReason; readonly resumeSeq: number }
  | { readonly _tag: "overflow"; readonly resumeSeq: number };

export interface Options {
  readonly maxEvents?: number | undefined;
  readonly subscriberBuffer?: number | undefined;
}

export const RETENTION_MS = 24 * 60 * 60 * 1000;

interface Entry {
  readonly eventSeq: number;
  readonly publishedAt: number;
  readonly signal: Extract<Signal, { readonly _tag: "event" }>;
}

interface Subscriber {
  readonly queue: Queue.Queue<Signal, Cause.Done>;
  /** The last sequence it was given, or had in its snapshot. */
  afterSeq: number;
}

interface Request {
  readonly lastEventId?: string | undefined;
  readonly after?: string | undefined;
}

// Each synchronous block below is atomic: JavaScript runs one at a time.
const make = Effect.fn("EventBus.make")(function* ({
  maxEvents = 10_000,
  subscriberBuffer: buffer = 1024,
}: Options = {}) {
  /** Cursors of another process reset their reader. */
  const bootEpoch: string = yield* Ids.unprefixed();
  const ring: Array<Entry> = [];
  let evictedThrough = 0;
  const subscribers = new Set<Subscriber>();
  let updating: UpdatingEvent | undefined;

  const evict = (now: number) => {
    const expired = Arr.takeWhile(ring, (entry) => entry.publishedAt + RETENTION_MS <= now).length;
    const evicted = ring.splice(0, Math.max(expired, ring.length - maxEvents, 0));
    evictedThrough = evicted.at(-1)?.eventSeq ?? evictedThrough;
  };

  const head = () => ring.at(-1)?.eventSeq ?? evictedThrough;

  /** Gives one entry to a subscriber, or ends one too slow to take it. */
  const deliver = (subscriber: Subscriber, entry: Entry) => {
    if (entry.eventSeq <= subscriber.afterSeq) return true;
    if (Queue.sizeUnsafe(subscriber.queue) >= buffer) {
      subscribers.delete(subscriber);
      Queue.offerUnsafe(subscriber.queue, { _tag: "overflow", resumeSeq: head() });
      Queue.endUnsafe(subscriber.queue);
      return false;
    }
    subscriber.afterSeq = entry.eventSeq;
    Queue.offerUnsafe(subscriber.queue, entry.signal);
    return true;
  };

  /** Appends one commit's events in order and gives them to every subscriber, waiting for none. */
  const publish = (events: ReadonlyArray<Events.SequencedEvent>) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      const commit = events[0]?.eventSeq ?? 0;
      for (const { draft, eventSeq } of events) {
        const event = { ...draft, id: Events.formatCursor(bootEpoch, eventSeq) };
        const entry: Entry = {
          eventSeq,
          publishedAt: now,
          signal: { _tag: "event", event, commit },
        };
        ring.push(entry);
        for (const subscriber of subscribers) deliver(subscriber, entry);
      }
      evict(now);
    });

  const broadcast = (signal: Signal, below: number) => {
    for (const { queue } of subscribers) {
      if (Queue.sizeUnsafe(queue) < below) Queue.offerUnsafe(queue, signal);
    }
  };

  /** Live only, and only to a subscriber with half its buffer left: committed events need the rest. */
  const publishMetrics = (event: MetricsEvent) =>
    Effect.sync(() => broadcast({ _tag: "metrics", event }, buffer / 2));

  /** Tells every subscriber, and every later one, that the node is about to stop. */
  const announceUpdating = (event: UpdatingEvent) =>
    Effect.sync(() => {
      updating = event;
      broadcast({ _tag: "updating", event }, buffer + 1);
    });

  const resetReason = (cursor: string | undefined): ResetReason | number | undefined => {
    if (cursor === undefined) return undefined;
    const position = Events.parseCursor(cursor);
    if (position === undefined) return "malformed_cursor";
    if (position.bootEpoch !== bootEpoch) return "boot_epoch_mismatch";
    return position.eventSeq < evictedThrough ? "evicted" : position.eventSeq;
  };

  const open = (queue: Subscriber["queue"], request: Request, now: number) => {
    evict(now);
    const start = resetReason(Events.resolveCursor(request));
    const replays = typeof start === "number";
    const subscriber: Subscriber = { queue, afterSeq: replays ? start : head() };
    if (typeof start === "string") {
      Queue.offerUnsafe(queue, { _tag: "reset", reason: start, resumeSeq: head() });
    }
    if (updating !== undefined) Queue.offerUnsafe(queue, { _tag: "updating", event: updating });
    if (!replays || ring.every((entry) => deliver(subscriber, entry))) subscribers.add(subscriber);
    return subscriber;
  };

  /** Replays what followed the cursor, then goes live with no gap or repeat; live without one. */
  const subscribe = Effect.fn("EventBus.subscribe")(function* (request: Request) {
    // Room for a `node.updating` and the last `overflow` past a full buffer.
    const queue = yield* Queue.make<Signal, Cause.Done>({
      capacity: buffer + 2,
      strategy: "dropping",
    });
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.acquireRelease(
      Effect.sync(() => open(queue, request, now)),
      (subscriber) =>
        Effect.sync(() => {
          subscribers.delete(subscriber);
          Queue.endUnsafe(queue);
        }),
    );
    return Queue.asDequeue(queue);
  });

  return {
    bootEpoch,
    publish,
    publishMetrics,
    announceUpdating,
    subscribe,
    subscriberCount: Effect.sync(() => subscribers.size),
  };
});

export class EventBus extends Context.Service<EventBus>()("alloco/events/EventBus", { make }) {}

export const layer = (options?: Options) => Layer.effect(EventBus, make(options));
