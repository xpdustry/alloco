import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { Query } from "effect/ui";

import { problemOf } from "../ui/problem.ts";
import type { Change } from "./changes.ts";
import * as CursorGate from "./CursorGate.ts";
import { jittered } from "./jittered.ts";

const BURST = 4;
const REFILL = Duration.millis(250);

const SWEEP = Duration.minutes(15);

const FIRST_RETRY = Duration.seconds(2);
const LONGEST_RETRY = Duration.minutes(1);

const waitAfter = (misses: number) =>
  Duration.min(Duration.times(FIRST_RETRY, 2 ** (misses - 1)), LONGEST_RETRY);

const isRefusal = (cause: Cause.Cause<unknown>) => {
  const { status } = problemOf(cause);
  return status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429;
};

interface Tracked<A> extends CursorGate.Reads {
  readonly target: Query.EntryTarget;
  readonly key: string;
  readonly ids: (snapshot: A) => ReadonlyArray<string>;
  readonly cursor: (snapshot: A) => string | null;
}

interface Bucket {
  readonly tokens: number;
  readonly at: number;
}

const refill = (bucket: Bucket, now: number): Bucket => {
  const earned = Math.floor((now - bucket.at) / Duration.toMillis(REFILL));
  return bucket.tokens + earned >= BURST
    ? { tokens: BURST, at: now }
    : { tokens: bucket.tokens + earned, at: bucket.at + earned * Duration.toMillis(REFILL) };
};

export class CursorSync extends Context.Service<
  CursorSync,
  {
    readonly track: <A, E, R>(
      entry: Tracked<A>,
      fetch: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly advance: (cursor: string, change: Change) => Effect.Effect<void>;
    readonly reopen: (cursor: string) => Effect.Effect<void>;
    readonly retryUnread: Effect.Effect<void>;
    readonly retryAll: Effect.Effect<void>;
    readonly oldest: Effect.Effect<string | null>;
  }
>()("panel/CursorSync") {
  static readonly layer = Layer.effect(
    CursorSync,
    Effect.gen(function* () {
      const cache = yield* Query.Cache;
      const scope = yield* Effect.scope;
      const gate = yield* Ref.make(CursorGate.empty);
      const bucket = yield* Ref.make<Bucket>({ tokens: BURST, at: 0 });
      const targets = new Map<string, Query.EntryTarget>();
      const work = yield* Latch.make();

      const invalidate = Effect.fn("CursorSync.invalidate")(function* (
        keys: ReadonlyArray<string>,
      ) {
        yield* Ref.update(gate, (state) => CursorGate.release(state, keys));
        yield* cache.invalidate(
          ...keys.map((key) => targets.get(key)).filter((target) => target !== undefined),
        );
      });

      const flush = Effect.gen(function* () {
        yield* work.await;
        const { queue, flights: before } = yield* Ref.get(gate);
        if (queue.length === 0) return yield* work.close;
        const now = yield* Clock.currentTimeMillis;
        const { tokens, at } = yield* Effect.map(Ref.get(bucket), (held) => refill(held, now));
        yield* Ref.set(bucket, { tokens, at });
        if (tokens === 0) return yield* Effect.sleep(REFILL);
        yield* invalidate(queue.slice(0, 1));
        // effect/ui only fetches what is watched, and starts a fetch one turn after it is asked to.
        yield* Effect.yieldNow;
        const { flights } = yield* Ref.get(gate);
        if (flights > before) yield* Ref.set(bucket, { tokens: tokens - 1, at });
      });
      yield* flush.pipe(Effect.forever, Effect.forkScoped);

      const change = (f: (state: CursorGate.CursorGate) => CursorGate.CursorGate) =>
        Effect.andThen(Ref.update(gate, f), work.open);

      const retryLater = Effect.fnUntraced(function* (key: string, flight: number) {
        const missed = (yield* Ref.get(gate)).entries[key]?.missed;
        if (missed?.flight !== flight) return;
        yield* Effect.flatMap(jittered(waitAfter(missed.count)), Effect.sleep);
        yield* change((state) => CursorGate.retry(state, key, flight));
      });

      const sweep = Effect.gen(function* () {
        yield* change(CursorGate.sweep);
        const { entries } = yield* Ref.get(gate);
        for (const key of targets.keys()) if (!Object.hasOwn(entries, key)) targets.delete(key);
      });
      yield* Effect.sleep(SWEEP).pipe(Effect.andThen(sweep), Effect.forever, Effect.forkScoped);

      return CursorSync.of({
        track: Effect.fn("CursorSync.track")(function* <A, E, R>(
          entry: Tracked<A>,
          fetch: Effect.Effect<A, E, R>,
        ) {
          targets.set(entry.key, entry.target);
          const flight = yield* Ref.modify(gate, (state) =>
            CursorGate.start(state, entry.key, entry),
          );
          const reader = yield* Effect.fiber;
          const { key } = entry;
          const settle = (exit: Exit.Exit<A, E>) => {
            if (Exit.isSuccess(exit))
              return change((state) =>
                CursorGate.land(state, key, flight, {
                  cursor: entry.cursor(exit.value),
                  ids: entry.ids(exit.value),
                }),
              );
            const { cause } = exit;
            const refused = isRefusal(cause);
            const missed = change((state) => CursorGate.abandon(state, key, flight, refused));
            return refused || Cause.hasInterruptsOnly(cause)
              ? missed
              : Effect.andThen(missed, retryLater(key, flight));
          };
          // effect/ui stores a snapshot when its fetch fiber ends. Invalidating before that restarts the fetch.
          return yield* fetch.pipe(
            Effect.onExit((exit) =>
              Fiber.await(reader).pipe(Effect.andThen(settle(exit)), Effect.forkIn(scope)),
            ),
          );
        }),
        advance: (cursor, about) => change((state) => CursorGate.advance(state, cursor, about)),
        reopen: (cursor) => change((state) => CursorGate.reopen(state, cursor)),
        retryUnread: change(CursorGate.retryUnread),
        retryAll: Effect.flatMap(Ref.get(gate), ({ entries }) => invalidate(Object.keys(entries))),
        oldest: Effect.map(Ref.get(gate), CursorGate.oldest),
      });
    }),
  );
}
