/**
 * A callback must work for every lifetime S, so it cannot use a key borrowed during another
 * acquisition. Only here, inside the permit, do we instantiate S with never. No service is added.
 */
import * as Effect from "effect/Effect";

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

export type Use<L extends LockOrder.Lock, K, A, E> = <S extends Lifetime>(
  locked: Locked<L, K, S>,
) => Effect.Effect<A, E, S>;

const borrow = <L extends LockOrder.Lock, K, A, E>(lock: L, key: K, use: Use<L, K, A, E>) =>
  LockOrder.lend((check) => use<never>(new Locked(lock, key, check)));

export const keyed = <L extends LockOrder.Lock>(lock: L & LockOrder.LiteralName<L["name"]>) => {
  const keys = KeyedLock.make<string>({ lock });
  return {
    withKey: <K extends string, A, E>(key: K, use: Use<L, K, A, E>) =>
      keys.withKey(key, borrow(lock, key, use)),
    tryKey: <K extends string, A, E>(key: K, use: Use<L, K, A, E>) =>
      keys.withPermitsIfAvailable(key, 1)(borrow(lock, key, use)),
  };
};

export const mutex = <L extends LockOrder.Lock>(lock: L & LockOrder.LiteralName<L["name"]>) =>
  Effect.map(LockOrder.mutex(lock), (mutex) => ({
    use: <A, E>(use: Use<L, void, A, E>) => mutex.withPermit(borrow(lock, undefined, use)),
  }));
