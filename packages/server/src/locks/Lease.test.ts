import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import * as Lease from "./Lease.ts";
import * as LockOrder from "./LockOrder.ts";

const unit = LockOrder.Locks.unit;
const read = <S>(key: Lease.Locked<typeof unit, string, S>) => key.value;

it.effect("only the acquisition that lent a key can use it", () =>
  Effect.gen(function* () {
    const lock = Lease.keyed(unit);
    const held = yield* lock.withKey("a", read);
    assert.strictEqual(held, "a");
    const previous = yield* lock.withKey("a", (key) => Effect.succeed(key));
    // @ts-expect-error -- a plain key is not a locked key.
    const raw = lock.withKey("a", () => read("b"));
    // @ts-expect-error -- a lookalike cannot replace the key inside a proof.
    const copied = lock.withKey("a", (a) => read({ lock: a.lock, value: Effect.succeed("b") }));
    // @ts-expect-error -- even retaking the same key gives a different lifetime.
    const stale = lock.tryKey("a", () => read(previous));
    const unnamed: LockOrder.Lock = unit;
    // @ts-expect-error -- a lock whose name is not a literal would pass for any lock.
    const anyLock = Lease.keyed(unnamed);
    assert.isTrue([raw, copied].every(Effect.isEffect));
    assert.isDefined(anyLock);
    const attempted = yield* Effect.exit(stale);
    assert.isTrue(Exit.isFailure(attempted));
  }),
);

it.effect(
  "a lease dies once its acquisition ends, in a finalizer or a fiber that outlives it",
  () =>
    Effect.gen(function* () {
      const lock = Lease.keyed(unit);
      const outer = yield* Scope.make();
      yield* lock.withKey("a", (a) =>
        Scope.provide(
          Effect.addFinalizer(() => Effect.asVoid(a.value)),
          outer,
        ),
      );
      const closed = yield* Effect.exit(Scope.close(outer, Exit.void));
      assert.isTrue(Exit.isFailure(closed) && Cause.hasDies(closed.cause));

      const released = yield* Deferred.make<void>();
      const child = yield* lock.withKey("a", (a) =>
        Effect.forkDetach(Effect.andThen(Deferred.await(released), a.value)),
      );
      yield* Deferred.succeed(released, undefined);
      const outlived = yield* Fiber.await(child);
      assert.isTrue(Exit.isFailure(outlived) && Cause.hasDies(outlived.cause));
    }),
);

it.effect(
  "lends one lease per key in ascending order, none for no key, and keeps requirements",
  () =>
    Effect.gen(function* () {
      const lock = Lease.keyed(unit);
      const taken = yield* lock.withKeys(["c", "a", "c", "b"], (all) =>
        Effect.forEach(all, read, { concurrency: 1 }),
      );
      assert.deepStrictEqual(taken, ["a", "b", "c"]);
      const none = yield* lock.withKeys([], (all) => Effect.succeed(all.length));
      assert.strictEqual(none, 0);
      // Keys given once, as from a map, are read once: a retry takes the same locks.
      const once = lock.withKeys(new Set(["b", "a"]).values(), (all) =>
        Effect.forEach(all, read, { concurrency: 1 }),
      );
      const first = yield* once;
      const retried = yield* once;
      assert.deepStrictEqual(
        [first, retried],
        [
          ["a", "b"],
          ["a", "b"],
        ],
      );
      // What the callback needs besides its lease is still the caller's to provide.
      const needs = lock.withKey<string, Scope.Scope, never, Scope.Scope>("a", () => Effect.scope);
      // @ts-expect-error -- unnamed, they are not inferred: inferring them would let a stale lease in.
      const unnamed = lock.withKey("a", () => Effect.scope);
      assert.isTrue(Effect.isEffect(unnamed));
      const scope = yield* Effect.scoped(needs);
      assert.isDefined(scope);
      const previousKey = yield* lock.withKey("a", (key) => Effect.succeed(key));
      // An effect built outside the lock keeps its requirements, inferred.
      const wrapped = yield* Effect.scoped(lock.withKey("a", Effect.scope));
      assert.isDefined(wrapped);
      // @ts-expect-error -- passed directly, a stale lease still needs a lifetime nothing provides.
      // @effect-diagnostics-next-line missingEffectContext:off
      const staleDirect: Effect.Effect<string> = lock.withKey("a", read(previousKey));
      assert.isTrue(Effect.isEffect(staleDirect));
      const mutex = yield* Lease.mutex(LockOrder.Locks.engineRecovery);
      const busy = yield* mutex.use(() => lock.tryKey("a", () => Effect.void));
      assert.isTrue(Option.isSome(busy));
    }),
);
