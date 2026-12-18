/**
 * Runs something again and again that is known to end: a retry with a limit, a file or a request
 * body read to its end. It stays in the trace it is in, which its end keeps small.
 *
 * The other half of `Loops`, which is for what may never end and so leaves the trace. Lint refuses
 * the raw `Effect.retry`, `Stream.runForEach` and `Stream.runDrain` (`alloco/no-raw-loop`), so one
 * of the two is always chosen. Nothing checks the choice here: a stream that never ends, read
 * through this, grows its trace until `TraceBudget` cuts it and the test suite's detector fails.
 */
import * as Effect from "effect/Effect";
import { dual } from "effect/Function";
import * as Stream from "effect/Stream";

/** What `retry` takes: `Effect.retry`'s options, with the most tries it may add. */
export type Limited<E> = Effect.Retry.Options<E> & { readonly times: number };

/** Tries `self` again as `Effect.retry` does, at most `times` more. */
export const retry: {
  <E, O extends Limited<E>>(
    options: O,
  ): <A, R>(self: Effect.Effect<A, E, R>) => Effect.Retry.Return<R, E, A, O>;
  <A, E, R, O extends Limited<E>>(
    self: Effect.Effect<A, E, R>,
    options: O,
  ): Effect.Retry.Return<R, E, A, O>;
} = dual(2, <A, E, R, O extends Limited<E>>(self: Effect.Effect<A, E, R>, options: O) =>
  Number.isFinite(options.times)
    ? Effect.retry(self, options)
    : Effect.die(new Error("Bounded.retry takes a finite number of times")),
);

/** Hands each element of a stream that ends to `handle`, as `Stream.runForEach` does. */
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
  ) => Stream.runForEach(stream, handle),
);

/** As `each`, until `handle` answers `false`: the rest of the stream is left unread. */
export const eachWhile: {
  <A, E2, R2>(
    handle: (element: A) => Effect.Effect<boolean, E2, R2>,
  ): <E, R>(stream: Stream.Stream<A, E, R>) => Effect.Effect<void, E | E2, R | R2>;
  <A, E, R, E2, R2>(
    stream: Stream.Stream<A, E, R>,
    handle: (element: A) => Effect.Effect<boolean, E2, R2>,
  ): Effect.Effect<void, E | E2, R | R2>;
} = dual(
  2,
  <A, E, R, E2, R2>(
    stream: Stream.Stream<A, E, R>,
    handle: (element: A) => Effect.Effect<boolean, E2, R2>,
  ) => Stream.runForEachWhile(stream, handle),
);

/** Reads a stream that ends to its end, for what reading it does. */
export const drain = <A, E, R>(stream: Stream.Stream<A, E, R>): Effect.Effect<void, E, R> =>
  Stream.runDrain(stream);
