/**
 * The only way to take a lock outside `locks/`. A callback must work for every lifetime S, so it
 * cannot use a key borrowed during another acquisition. Only here, inside the permit, do we
 * instantiate S with never. No service is added.
 *
 * A callback that needs services besides its lease names them as the last type argument (`R`):
 * inferring them would also infer the lifetime, and let a stale lease through. A wrapper around an
 * effect its caller built passes that effect instead: it cannot hold a lease of this acquisition,
 * so its requirements are inferred.
 */
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Str from "effect/String";

import * as KeyedLock from "./KeyedLock.ts";
import * as LockOrder from "./LockOrder.ts";

export type Lifetime = LockOrder.Lifetime;

/** The key is part of the proof. A plain ID, or a copy with a different value, cannot stand in. */
class Locked<L extends LockOrder.Lock, K, S> {
  readonly lock: L;
  readonly #value: Effect.Effect<K, never, S>;

  constructor(lock: L, key: K, check: Effect.Effect<void>) {
    this.lock = lock;
    this.#value = Effect.as(check, key);
  }

  get value() {
    return this.#value;
  }
}
export type { Locked };

export type Use<L extends LockOrder.Lock, K, A, E, R = never> = <S extends Lifetime>(
  locked: Locked<L, K, S>,
) => Effect.Effect<A, E, NoInfer<R> | S>;

/** One lease per key, in the order they were taken; none for no key. */
export type UseAll<L extends LockOrder.Lock, K, A, E, R = never> = <S extends Lifetime>(
  locked: ReadonlyArray<Locked<L, K, S>>,
) => Effect.Effect<A, E, NoInfer<R> | S>;

type Named<L extends LockOrder.Lock> = L & LockOrder.LiteralName<L["name"]>;

const borrow = <L extends LockOrder.Lock, K, A, E, R>(
  lock: L,
  key: K,
  use: Use<L, K, A, E, R>,
): Effect.Effect<A, E, R> => LockOrder.lend((check) => use<never>(new Locked(lock, key, check)));

/** Per-key lock. With `permits` above one, `tryKey` takes one share and `withKey` all of them. */
export const keyed = <L extends LockOrder.Lock>(
  lock: Named<L>,
  options?: { readonly permits?: number },
) => {
  const keys = KeyedLock.make<string>({ lock, permits: options?.permits ?? 1 });
  const all = <K extends string, A, E, R>(
    sorted: ReadonlyArray<K>,
    taken: ReadonlyArray<Locked<L, K, never>>,
    use: UseAll<L, K, A, E, R>,
  ): Effect.Effect<A, E, R> => {
    const key = sorted[taken.length];
    if (key === undefined) return use<never>(taken);
    return keys.withKey(
      key,
      LockOrder.lend((check) => all(sorted, [...taken, new Locked(lock, key, check)], use)),
    );
  };
  /** Holds every permit of `key` around `use`, or around an effect that holds no lease of it. */
  function withKey<K extends string, A, E, R = never>(
    key: K,
    use: Use<L, K, A, E, R>,
  ): Effect.Effect<A, E, NoInfer<R>>;
  function withKey<K extends string, A, E, R>(
    key: K,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R>;
  function withKey<K extends string, A, E, R>(
    key: K,
    run: Use<L, K, A, E, R> | Effect.Effect<A, E, R>,
  ) {
    return keys.withKey(key, Effect.isEffect(run) ? run : borrow(lock, key, run));
  }

  /** Runs `use` (or an effect) with one permit of `key` only if it is free now; `None` otherwise. */
  function tryKey<K extends string, A, E, R = never>(
    key: K,
    use: Use<L, K, A, E, R>,
  ): Effect.Effect<Option.Option<A>, E, NoInfer<R>>;
  function tryKey<K extends string, A, E, R>(
    key: K,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<Option.Option<A>, E, R>;
  function tryKey<K extends string, A, E, R>(
    key: K,
    run: Use<L, K, A, E, R> | Effect.Effect<A, E, R>,
  ) {
    return keys.withPermitsIfAvailable(key, 1)(Effect.isEffect(run) ? run : borrow(lock, key, run));
  }

  /**
   * Holds every key, deduplicated and in ascending order so two callers never deadlock. The keys
   * are read once, here, so a retry takes the same ones.
   */
  function withKeys<K extends string, A, E, R = never>(
    wanted: Iterable<K>,
    use: UseAll<L, K, A, E, R>,
  ): Effect.Effect<A, E, NoInfer<R>>;
  function withKeys<K extends string, A, E, R>(
    wanted: Iterable<K>,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R>;
  function withKeys<K extends string, A, E, R>(
    wanted: Iterable<K>,
    run: UseAll<L, K, A, E, R> | Effect.Effect<A, E, R>,
  ) {
    const sorted = Arr.sort(Arr.dedupe(wanted), Str.Order);
    return Effect.suspend(() => all(sorted, [], Effect.isEffect(run) ? () => run : run));
  }

  return { withKey, tryKey, withKeys };
};

export interface Mutex<L extends LockOrder.Lock> {
  readonly use: {
    <A, E, R = never>(use: Use<L, void, A, E, R>): Effect.Effect<A, E, NoInfer<R>>;
    /** Around an effect the caller built, which can hold no lease of this acquisition. */
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  };
}

/**
 * One lock, or one per owner made where its owner is (a run, a ring): `key` then names the owner
 * for the ascending-key order between locks of the same rank.
 */
export const mutexUnsafe = <L extends LockOrder.Lock>(lock: Named<L>, key?: string): Mutex<L> => {
  const semaphore = Semaphore.makeUnsafe(1);
  function use<A, E, R = never>(use: Use<L, void, A, E, R>): Effect.Effect<A, E, NoInfer<R>>;
  function use<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  function use<A, E, R>(run: Use<L, void, A, E, R> | Effect.Effect<A, E, R>) {
    const held = Effect.isEffect(run) ? run : borrow(lock, undefined, run);
    return LockOrder.holding(lock, key)(semaphore.withPermit(held));
  }
  return { use };
};

export const mutex = <L extends LockOrder.Lock>(
  lock: Named<L>,
  key?: string,
): Effect.Effect<Mutex<L>> => Effect.sync(() => mutexUnsafe(lock, key));
