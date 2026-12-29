/** How a loop sleeps until there is something to do, without missing what comes while it works. */
import type { EventBus, Signal } from "@alloco/core/events/EventBus.ts";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

/** Wakes that come before the loop takes one count as one. */
export const make = Effect.map(Queue.sliding<void>(1), (wakes) => ({
  /** Never waits. */
  wake: Effect.asVoid(Queue.offer(wakes, undefined)),
  /** The next wake, for the one loop that is woken. */
  next: Queue.take(wakes),
  /** The next wake, then `quiet`, for what comes with it. */
  settled: (quiet: Duration.Duration) =>
    Queue.take(wakes).pipe(
      Effect.andThen(Effect.sleep(quiet)),
      Effect.andThen(Queue.clear(wakes)),
      Effect.asVoid,
    ),
}));

/** Runs `wake` on each signal that `stirs`, until the scope closes. */
export const onSignals = (
  bus: EventBus["Service"],
  stirs: (signal: Signal) => boolean,
  wake: Effect.Effect<void>,
) =>
  // An overflowing subscription ends; waking covers what it dropped, and it subscribes again.
  Effect.scoped(
    Effect.flatMap(bus.subscribe({}), (signals) =>
      Queue.take(signals).pipe(
        Effect.flatMap((signal) => (stirs(signal) ? wake : Effect.void)),
        Loops.forever,
      ),
    ),
  ).pipe(Effect.ignoreCause, Loops.forever, Background.forkScoped);
