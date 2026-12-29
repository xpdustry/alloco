import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";

import * as KeyedLock from "./KeyedLock.ts";
import * as Lease from "./Lease.ts";
import * as LockOrder from "./LockOrder.ts";
import * as TxScope from "./TxScope.ts";
import * as VolumeStartLocks from "./VolumeStartLocks.ts";

const outerLock = { name: "test.outer", rank: 1 } as const;
const keyedLock = { name: "test.keyed", rank: 2 } as const;
const innerLock = { name: "test.inner", rank: 3 } as const;

/** The violation `effect` dies with, if it dies of one. */
const violationOf = Effect.fnUntraced(function* <A, E>(effect: Effect.Effect<A, E>) {
  const exit = yield* Effect.exit(effect);
  const defect = Exit.isSuccess(exit) ? undefined : Cause.squash(exit.cause);
  return typeof defect === "string" ? defect : undefined;
});

/** Holds `lock` until `release` is called. */
const holding = Effect.fnUntraced(function* (
  lock: (held: Effect.Effect<void>) => Effect.Effect<void>,
) {
  const held = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const holder = yield* Effect.forkChild(
    lock(Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(release))),
  );
  yield* Deferred.await(held);
  return { release: Effect.andThen(Deferred.succeed(release, undefined), Fiber.join(holder)) };
});

describe("Lease", () => {
  const read = <S>(key: Lease.Locked<typeof keyedLock, string, S>) => key.value;

  it.effect("lends a lease only its own acquisition can use", () =>
    Effect.gen(function* () {
      const lock = Lease.keyed(keyedLock);
      const lent = yield* lock.withKey("a", read);
      assert.strictEqual(lent, "a");
      const previous = yield* lock.withKey("a", (key) => Effect.succeed(key));
      const unnamed: LockOrder.Lock = keyedLock;
      const refused = [
        // @ts-expect-error -- a plain key is not a locked key.
        () => lock.withKey("a", () => read("b")),
        // @ts-expect-error -- a lookalike cannot replace the key inside a proof.
        () => lock.withKey("a", (a) => read({ lock: a.lock, value: Effect.succeed("b") })),
        // @ts-expect-error -- even retaking the same key gives a different lifetime.
        () => lock.tryKey("a", () => read(previous)),
        // @ts-expect-error -- a lock whose name is not a literal would pass for any lock.
        () => Lease.keyed(unnamed),
        // @ts-expect-error -- unnamed, services are not inferred: that would let a stale lease in.
        () => lock.withKey("a", () => Effect.scope),
      ];
      assert.lengthOf(refused, 5);
      const named = lock.withKey<string, Scope.Scope, never, Scope.Scope>("a", () => Effect.scope);
      const scope = yield* Effect.scoped(named);
      assert.isDefined(scope);
    }),
  );

  it.effect("serializes a key, lets others run, and tries one without waiting", () =>
    Effect.gen(function* () {
      const lock = Lease.keyed(keyedLock, { permits: 2 });
      const { release } = yield* holding((held) => lock.withKey("a", held));
      const waiting = yield* Effect.forkChild(lock.withKey("a", read), { startImmediately: true });
      const other = yield* lock.withKey("b", read);
      assert.strictEqual(other, "b");
      const busy = yield* lock.tryKey("a", read);
      assert.strictEqual(busy._tag, "None");
      assert.isUndefined(waiting.pollUnsafe());
      yield* release;
      const waited = yield* Fiber.join(waiting);
      assert.strictEqual(waited, "a");
      // One try takes one of the two permits, so another still fits beside it.
      const trying = LockOrder.detached(lock.tryKey("a", Effect.void));
      const beside = yield* lock.tryKey("a", trying);
      assert.isTrue(Option.isSome(Option.flatten(beside)));
    }),
  );

  it.effect("takes many keys once each in ascending order, so opposite requests both end", () =>
    Effect.gen(function* () {
      const lock = Lease.keyed(keyedLock);
      const taken = yield* lock.withKeys(["c", "a", "c", "b"], (all) =>
        Effect.forEach(all, read, { concurrency: 1 }),
      );
      assert.deepStrictEqual(taken, ["a", "b", "c"]);
      yield* Effect.all(
        [lock.withKeys(["a", "b"], Effect.yieldNow), lock.withKeys(["b", "a"], Effect.yieldNow)],
        { concurrency: "unbounded" },
      );
    }),
  );
});

it.effect("forgets a key once its last holder or waiter leaves, even on failure", () =>
  Effect.gen(function* () {
    const using = KeyedLock.make(1);
    const semaphoreOf = using("a", Effect.succeed);
    const first = yield* semaphoreOf;
    yield* Effect.exit(using("a", () => Effect.fail("boom")));
    const { release } = yield* holding((held) => using("a", () => held));
    const held = yield* semaphoreOf;
    const beside = yield* semaphoreOf;
    assert.strictEqual(beside, held, "one that leaves takes nothing from the holder");
    yield* release;
    const after = yield* semaphoreOf;
    assert.strictEqual(new Set([first, held, after]).size, 3, "an idle key starts over");
  }),
);

describe("LockOrder", () => {
  it("ranks every lock of the process apart", () => {
    const ranks = Object.values(LockOrder.Locks).map((lock) => lock.rank);
    assert.lengthOf(new Set(ranks), ranks.length);
  });

  it.effect("dies taking a lock out of order, naming both, rather than wait for ever", () =>
    Effect.gen(function* () {
      const outer = yield* Lease.mutex(outerLock);
      const inner = yield* Lease.mutex(innerLock, "unit_1");
      const twin = yield* Lease.mutex({ name: "test.twin", rank: innerLock.rank } as const);
      const keyed = Lease.keyed(keyedLock);
      const violation = yield* violationOf(inner.use(outer.use(Effect.void)));
      assert.strictEqual(
        violation,
        "lock order violation: taking test.outer (rank 1) while holding test.inner (rank 3, key" +
          " unit_1) (held: test.inner (rank 3, key unit_1)); take locks in ascending rank",
      );
      const taking = "taking test.keyed (rank 2, key a)";
      const cases = [
        [inner.use(twin.use(Effect.void)), "taking test.twin (rank 3) while holding test.inner"],
        [keyed.withKey("b", keyed.withKey("a", Effect.void)), taking],
        [keyed.withKey("a", keyed.withKey("a", Effect.void)), taking],
        [keyed.tryKey("a", outer.use(Effect.void)), "taking test.outer (rank 1)"],
      ] as const;
      for (const [effect, violation] of cases) {
        const found = yield* violationOf<unknown, never>(effect);
        assert.include(found, violation);
      }
      yield* outer.use(keyed.withKey("a", keyed.withKey("b", inner.use(Effect.void))));
    }),
  );

  it.effect("holds nothing once a section fails or is interrupted", () =>
    Effect.gen(function* () {
      const outer = yield* Lease.mutex(outerLock);
      const inner = yield* Lease.mutex(innerLock);
      yield* Effect.exit(inner.use(Effect.fail("boom")));
      yield* Effect.exit(inner.use(Effect.interrupt));
      yield* outer.use(inner.use(Effect.void));
    }),
  );

  it.effect("a forked child holds what its parent holds, and a detached fiber nothing", () =>
    Effect.gen(function* () {
      const outer = yield* Lease.mutex(outerLock);
      const inner = yield* Lease.mutex(innerLock);
      const take = outer.use(Effect.void);
      const forked = (work: Effect.Effect<void>) =>
        inner.use(Effect.flatMap(Effect.forkDetach(work), Fiber.await)).pipe(Effect.flatten);
      const inherited = yield* violationOf(forked(take));
      assert.include(inherited, "taking test.outer");
      const detached = yield* violationOf(forked(LockOrder.detached(take)));
      assert.isUndefined(detached);
    }),
  );
});

it.effect("refuses a slow call inside the write transaction, before it runs", () =>
  Effect.gen(function* () {
    let calls = 0;
    const slow = TxScope.fenced("engine.list", () => Effect.sync(() => (calls += 1)));
    const violation = yield* violationOf(TxScope.insideWriteTx(slow()));
    assert.strictEqual(violation, "engine.list cannot run inside a write transaction");
    assert.strictEqual(calls, 0);
    yield* TxScope.insideWriteTx(TxScope.outsideWriteTx(slow()));
    assert.strictEqual(calls, 1);
  }),
);

it.effect("VolumeStartLocks tries volumes without waiting: all of them, or none", () =>
  Effect.gen(function* () {
    const locks = yield* VolumeStartLocks.VolumeStartLocks;
    const { release } = yield* holding((held) => locks.withVolumes(["vol_2"], held));
    const refused = yield* locks.tryVolumes(["vol_1", "vol_2"], Effect.die("ran beside a start"));
    assert.isTrue(Option.isNone(refused));
    yield* release;
    const free = yield* locks.tryVolumes(["vol_2", "vol_1"], Effect.void);
    assert.isTrue(Option.isSome(free));
  }).pipe(Effect.provide(VolumeStartLocks.layer)),
);
