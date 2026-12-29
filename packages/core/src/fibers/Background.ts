/**
 * Starts the fibers that outlive what starts them: a loop a layer keeps running, a timer, an
 * operation's driver. Each leaves the span and the locks it is started under. With `trace`, it
 * runs in one span of that name, linked to the span that started it: only for work that ends.
 *
 * A fiber that ends with the work that starts it goes through `Attached`. Lint refuses a raw fork.
 */
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as FiberMap from "effect/FiberMap";
import type * as Scope from "effect/Scope";

import * as LockOrder from "#locks/LockOrder.ts";

import * as Spans from "./Spans.ts";

interface Trace {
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

const detached = <A, E, R>(effect: Effect.Effect<A, E, R>, options?: Trace) =>
  LockOrder.detached(
    options?.trace === undefined ? Spans.detached(effect) : Spans.ownTrace(options.trace)(effect),
  );

/** Forks `effect` into the current scope, which a layer's `make` keeps open as long as it lives. */
export const forkScoped = <A, E, R>(effect: Effect.Effect<A, E, R>, options?: Fork) =>
  Effect.forkScoped(detached(effect, options), options);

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
