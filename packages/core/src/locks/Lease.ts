/**
 * The only way to take a lock outside `locks/`. The lease a callback gets works in that callback
 * alone: its lifetime `S` is fresh for each acquisition, so a function that asks for a lease can
 * only run while the lock is held. A callback that needs services names them as the last type
 * argument (`R`): inferring them would infer the lifetime too, and let a stale lease through.
 */
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Str from "effect/String";

import * as KeyedLock from "./KeyedLock.ts";
import * as LockOrder from "./LockOrder.ts";

export type Lifetime = LockOrder.Lifetime;

/** The private field makes it nominal: no plain ID or copy with another key can stand in. */
class Locked<L extends LockOrder.Lock, K, S> {
  readonly lock: L;
  readonly #key: K;

  constructor(lock: L, key: K) {
    this.lock = lock;
    this.#key = key;
  }

  get value(): Effect.Effect<K, never, S> {
    return Effect.succeed(this.#key);
  }
}
export type { Locked };

export type Use<L extends LockOrder.Lock, K, A, E, R = never> = <S extends Lifetime>(
  locked: Locked<L, K, S>,
) => Effect.Effect<A, E, NoInfer<R> | S>;

/** One lease per key, in the order they were taken; none for no key. */
type UseAll<L extends LockOrder.Lock, K, A, E, R = never> = <S extends Lifetime>(
  locked: ReadonlyArray<Locked<L, K, S>>,
) => Effect.Effect<A, E, NoInfer<R> | S>;

type Named<L extends LockOrder.Lock> = L & LockOrder.LiteralName<L["name"]>;

/** Runs `use` with a lease, or an effect its caller built, which cannot hold one. */
const lend = <L extends LockOrder.Lock, K, A, E, R>(
  lock: L,
  key: K,
  run: Use<L, K, A, E, R> | Effect.Effect<A, E, R>,
) => (Effect.isEffect(run) ? run : Effect.suspend(() => run<never>(new Locked(lock, key))));

/** Per-key lock. With `permits` above one, `tryKey` takes one share and `withKey` all of them. */
export const keyed = <L extends LockOrder.Lock>(
  lock: Named<L>,
  { permits = 1 }: { readonly permits?: number } = {},
) => {
  const using = KeyedLock.make(permits);

  const hold = <A, E, R>(key: string, effect: Effect.Effect<A, E, R>) =>
    using(key, (semaphore) =>
      semaphore.withPermits(permits)(effect).pipe(LockOrder.holding(lock, key)),
    );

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
    return hold(key, lend(lock, key, run));
  }

  /** Runs with one permit of `key` only if it is free now; `None` otherwise. */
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
    return using(key, (semaphore) =>
      semaphore.withPermitsIfAvailable(1)(lend(lock, key, run).pipe(LockOrder.holding(lock, key))),
    );
  }

  /** Holds every key, deduplicated and in ascending order, so two callers never deadlock. */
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
    const keys = Arr.sort(Arr.dedupe(wanted), Str.Order);
    const held = Effect.isEffect(run)
      ? run
      : Effect.suspend(() => run<never>(Arr.map(keys, (key) => new Locked(lock, key))));
    return Arr.reduceRight(keys, held, (inner, key) => hold(key, inner));
  }

  return { withKey, tryKey, withKeys };
};

export interface Mutex<L extends LockOrder.Lock> {
  readonly use: {
    <A, E, R = never>(use: Use<L, void, A, E, R>): Effect.Effect<A, E, NoInfer<R>>;
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  };
}

/** One lock. `key` names its owner where each owner has one, for the order between them. */
export const mutexUnsafe = <L extends LockOrder.Lock>(lock: Named<L>, key?: string): Mutex<L> => {
  const semaphore = Semaphore.makeUnsafe(1);
  function use<A, E, R = never>(use: Use<L, void, A, E, R>): Effect.Effect<A, E, NoInfer<R>>;
  function use<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  function use<A, E, R>(run: Use<L, void, A, E, R> | Effect.Effect<A, E, R>) {
    return LockOrder.holding(lock, key)(semaphore.withPermit(lend(lock, undefined, run)));
  }
  return { use };
};

export const mutex = <L extends LockOrder.Lock>(lock: Named<L>, key?: string) =>
  Effect.sync(() => mutexUnsafe(lock, key));
