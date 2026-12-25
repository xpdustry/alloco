/**
 * Starts the fibers that outlive what starts them: a loop a layer keeps running, a stream's
 * consumer, a timer, an operation's driver. The only way to start one: lint refuses a raw fork
 * (`alloco/no-raw-fork`).
 *
 * A forked fiber inherits the span it is forked under and the locks held there. Long after that
 * span ended, every span the fiber makes would still join its trace, which grows until the tracing
 * backend rejects it. So each fiber started here leaves both behind: the spans it makes start
 * their own traces. With `trace`, the fiber runs in one span of that name instead, linked to the
 * span that started it; only for work that ends, such as an operation.
 *
 * A fiber that ends with the work that starts it belongs in that work's trace: see `Attached`.
 */
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as FiberMap from "effect/FiberMap";
import type * as Scope from "effect/Scope";

import * as LockOrder from "#locks/LockOrder.ts";

import * as Spans from "./Spans.ts";

interface Trace {
  /** Runs the fiber in one span of this name, linked to the span that started it. */
  readonly trace?: string | undefined;
}

interface Fork extends Trace {
  readonly startImmediately?: boolean | undefined;
  readonly uninterruptible?: boolean | "inherit" | undefined;
}

interface Run extends Trace {
  readonly onlyIfMissing?: boolean;
  readonly propagateInterruption?: boolean | undefined;
  readonly startImmediately?: boolean | undefined;
}

/** `effect` without the span it is started under and the locks held there. */
const detached = <A, E, R>(effect: Effect.Effect<A, E, R>, options?: Trace) =>
  LockOrder.detached(
    options?.trace === undefined ? Spans.detached(effect) : Spans.ownTrace(options.trace)(effect),
  );

/** Forks `effect` into the current scope, which a layer's `make` keeps open as long as it lives. */
export const forkScoped = <A, E, R>(effect: Effect.Effect<A, E, R>, options?: Fork) =>
  Effect.forkScoped(detached(effect, options), options);

/** Forks `effect` into `scope`. */
export const forkIn =
  (scope: Scope.Scope, options?: Fork) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.forkIn(detached(effect, options), scope, options);

/** Forks `effect` owned by nothing: it runs to its end whatever happens to what started it. */
export const forkDetach =
  (options?: Fork) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.forkDetach(detached(effect, options), options);

/** Forks `effect` into `map` under `key`, as `FiberMap.run` does. */
export const run =
  <K, A, E>(map: FiberMap.FiberMap<K, A, E>, key: K, options?: Run) =>
  <R, XE extends E, XA extends A>(effect: Effect.Effect<XA, XE, R>) =>
    FiberMap.run(map, key, detached(effect, options), options);

/** Forks `effect` as the one fiber `handle` keeps, as `FiberHandle.run` does. */
export const runOnly =
  <A, E>(handle: FiberHandle.FiberHandle<A, E>, options?: Run) =>
  <R, XE extends E, XA extends A>(effect: Effect.Effect<XA, XE, R>) =>
    FiberHandle.run(handle, detached(effect, options), options);
