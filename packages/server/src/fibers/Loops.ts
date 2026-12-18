/**
 * Runs something again and again that may never end: a loop, the handler of a stream of events, a
 * retry with no limit. The only way to: lint refuses `Effect.forever`, `Effect.repeat`,
 * `Stream.runForEach`, `Effect.retry` and their kin (`alloco/no-raw-loop`).
 *
 * A loop run inside a span puts every pass it ever makes into that span's trace, which grows until
 * the tracing backend rejects it. So a loop here runs outside the span it is in, its schedule and
 * its `while` and `until` too: the spans a pass makes start their own traces, each linked to the
 * span the loop left. Name a pass with `Effect.fn` to see it as one trace; turn tracing off
 * (`Effect.withTracerEnabled(false)`) for a poll that would only add noise.
 *
 * What is known to end, and so may stay in its trace, goes through `Bounded` instead.
 */
import * as Effect from "effect/Effect";
import { dual } from "effect/Function";
import * as Stream from "effect/Stream";

import * as Spans from "./Spans.ts";

/** Runs `pass` until it fails or is interrupted. */
export const forever = <A, E, R>(pass: Effect.Effect<A, E, R>) => Spans.apart(Effect.forever(pass));

/** Runs `pass` as `Effect.repeat` does: on a schedule, a number of times, while or until. */
export const repeat =
  <O extends Effect.Repeat.Options<A>, A>(options: O) =>
  <E, R>(pass: Effect.Effect<A, E, R>) =>
    Spans.apart(Effect.repeat(pass, options));

/**
 * Hands each element of `stream` to `handle`, as `Stream.runForEach` does. A stream of events or
 * log lines may never end, so it is read and handled outside the span it is started in.
 */
export const each: {
  <A, X, E2, R2>(
    handle: (element: A) => Effect.Effect<X, E2, R2>,
  ): <E, R>(stream: Stream.Stream<A, E, R>) => Effect.Effect<void, E | E2, R | R2>;
  <A, E, R, X, E2, R2>(
    stream: Stream.Stream<A, E, R>,
    handle: (element: A) => Effect.Effect<X, E2, R2>,
  ): Effect.Effect<void, E | E2, R | R2>;
} = dual(
  2,
  <A, E, R, X, E2, R2>(
    stream: Stream.Stream<A, E, R>,
    handle: (element: A) => Effect.Effect<X, E2, R2>,
  ) => Spans.apart(Stream.runForEach(stream, handle)),
);

/**
 * Tries `self` again as `Effect.retry` does, for as long as the options say: possibly forever. The
 * first try stays in the trace it was asked in. Each later one starts its own, linked to the span
 * it left, or waiting out a full disk for a night would put every try into one trace.
 */
export const retry =
  <E, O extends Effect.Retry.Options<E>>(options: O) =>
  <A, R>(self: Effect.Effect<A, E, R>): Effect.Retry.Return<R, E, A, O> =>
    Effect.suspend(() => {
      let tried = false;
      const attempt = Effect.suspend(() => {
        if (tried) return Spans.apart(self);
        tried = true;
        return self;
      });
      return Effect.retry(attempt, options);
    });
