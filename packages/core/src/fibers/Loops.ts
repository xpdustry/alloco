/**
 * Runs again and again what may never end: a loop, the handler of a stream of events, a retry with
 * no limit. It runs outside the span it is in, so each pass starts its own traces: name a pass with
 * `Effect.fn` to see it as one, and turn tracing off for a poll that would only add noise. What is
 * known to end goes through `Bounded`. Lint refuses the raw functions.
 */
import * as Effect from "effect/Effect";
import { dual } from "effect/Function";
import * as Stream from "effect/Stream";

import * as Spans from "./Spans.ts";

export const forever = <A, E, R>(pass: Effect.Effect<A, E, R>) => Spans.apart(Effect.forever(pass));

export const repeat =
  <O extends Effect.Repeat.Options<A>, A>(options: O) =>
  <E, R>(pass: Effect.Effect<A, E, R>) =>
    Spans.apart(Effect.repeat(pass, options));

export const each: typeof Stream.runForEach = dual(
  2,
  <A, E, R, X, E2, R2>(
    stream: Stream.Stream<A, E, R>,
    handle: (element: A) => Effect.Effect<X, E2, R2>,
  ) => Spans.apart(Stream.runForEach(stream, handle)),
);

/** `Effect.retry`, whose first try alone stays in the trace it was asked in. */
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
