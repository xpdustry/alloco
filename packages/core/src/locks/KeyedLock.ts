/** Per-key semaphore that evicts each key once no fiber holds or waits on it, checked against `LockOrder.Locks`. */
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Str from "effect/String";

import * as LockOrder from "./LockOrder.ts";

interface Entry {
  readonly semaphore: Semaphore.Semaphore;
  users: number;
}

interface KeyedLock<K extends string> {
  /** Runs `effect` while holding all permits for `key`. */
  readonly withKey: <A, E, R>(key: K, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** Acquires all keys deduplicated in sorted order to prevent deadlocks. */
  readonly withKeys: <A, E, R>(
    keys: Iterable<K>,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly withPermits: (
    key: K,
    permits: number,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** Runs `effect` only if `permits` are immediately available; returns `None` otherwise. */
  readonly withPermitsIfAvailable: (
    key: K,
    permits: number,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<Option.Option<A>, E, R>;
  readonly size: Effect.Effect<number>;
}

/** `permits` defaults to `1` (mutex); use `> 1` for shared/exclusive locking. */
export const make = <K extends string>(options: {
  readonly lock: LockOrder.Lock;
  readonly permits?: number;
}) => {
  const permits = options.permits ?? 1;
  const entries = new Map<K, Entry>();

  const acquire = (key: K) =>
    Effect.sync(() => {
      const entry = entries.get(key) ?? { semaphore: Semaphore.makeUnsafe(permits), users: 0 };
      entry.users += 1;
      entries.set(key, entry);
      return entry;
    });

  const release = (key: K, entry: Entry) =>
    Effect.sync(() => {
      entry.users -= 1;
      if (entry.users === 0) entries.delete(key);
    });

  const using = <A, E, R>(
    key: K,
    use: (semaphore: Semaphore.Semaphore) => Effect.Effect<A, E, R>,
  ) =>
    Effect.acquireUseRelease(
      acquire(key),
      (entry) => use(entry.semaphore),
      (entry) => release(key, entry),
    );

  const withPermits: KeyedLock<K>["withPermits"] = (key, count) => (effect) =>
    using(key, (semaphore) =>
      semaphore.withPermits(count)(effect).pipe(LockOrder.holding(options.lock, key)),
    );

  const withKey: KeyedLock<K>["withKey"] = (key, effect) => withPermits(key, permits)(effect);

  const withKeys: KeyedLock<K>["withKeys"] = (keys, effect) =>
    Arr.reduceRight(Arr.sort(Arr.dedupe(keys), Str.Order), effect, (inner, key) =>
      withKey(key, inner),
    );

  const withPermitsIfAvailable: KeyedLock<K>["withPermitsIfAvailable"] = (key, count) => (effect) =>
    using(key, (semaphore) =>
      semaphore.withPermitsIfAvailable(count)(effect.pipe(LockOrder.holding(options.lock, key))),
    );

  const lock: KeyedLock<K> = {
    withKey,
    withKeys,
    withPermits,
    withPermitsIfAvailable,
    size: Effect.sync(() => entries.size),
  };
  return lock;
};
