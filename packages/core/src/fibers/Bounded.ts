/**
 * Runs again and again what is known to end: a retry with a limit, a file or a request body read
 * to its end. It stays in the trace it is in. `Loops` is for what may never end. Lint refuses the
 * raw functions, so one of the two is always chosen.
 */
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

type Limited<E> = Effect.Retry.Options<E> & { readonly times: number };

/** `Effect.retry`, which must say how many times. */
export const retry: {
  <E, O extends Limited<E>>(
    options: O,
  ): <A, R>(self: Effect.Effect<A, E, R>) => Effect.Retry.Return<R, E, A, O>;
  <A, E, R, O extends Limited<E>>(
    self: Effect.Effect<A, E, R>,
    options: O,
  ): Effect.Retry.Return<R, E, A, O>;
} = Effect.retry;

export const each = Stream.runForEach;
export const eachWhile = Stream.runForEachWhile;
export const drain = Stream.runDrain;
