import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as KeyedLock from "./KeyedLock.ts";

const lock = { name: "test.keyed", rank: 1 };

describe("KeyedLock", () => {
  it.effect("serializes one key and lets other keys run", () =>
    Effect.gen(function* () {
      const keyed = KeyedLock.make<string>({ lock });
      const gate = yield* Deferred.make<void>();
      const order = yield* Ref.make<ReadonlyArray<string>>([]);
      const note = (entry: string) => Ref.update(order, (seen) => [...seen, entry]);

      const first = yield* keyed
        .withKey(
          "a",
          note("a1").pipe(Effect.andThen(Deferred.await(gate)), Effect.andThen(note("a1 done"))),
        )
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      const second = yield* keyed.withKey("a", note("a2")).pipe(Effect.forkChild);
      yield* keyed.withKey("b", note("b"));
      yield* Effect.yieldNow;

      const meanwhile = yield* Ref.get(order);
      assert.deepStrictEqual(meanwhile, ["a1", "b"]);
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      const finished = yield* Ref.get(order);
      assert.deepStrictEqual(finished, ["a1", "b", "a1 done", "a2"]);
    }),
  );

  it.effect("evicts a key once its last holder or waiter leaves, even on failure", () =>
    Effect.gen(function* () {
      const keyed = KeyedLock.make<string>({ lock });
      yield* keyed.withKey("a", Effect.void);
      yield* Effect.exit(keyed.withKey("b", Effect.fail("boom")));
      const idle = yield* keyed.size;
      assert.strictEqual(idle, 0);

      const gate = yield* Deferred.make<void>();
      const holder = yield* keyed.withKey("a", Deferred.await(gate)).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      const waiter = yield* keyed.withKey("a", Effect.void).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      const contended = yield* keyed.size;
      assert.strictEqual(contended, 1);

      yield* Fiber.interrupt(waiter);
      const held = yield* keyed.size;
      assert.strictEqual(held, 1, "the holder still has it");
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(holder);
      const after = yield* keyed.size;
      assert.strictEqual(after, 0);
    }),
  );

  it.effect("takes many keys deduplicated and in sorted order", () =>
    Effect.gen(function* () {
      const keyed = KeyedLock.make<string>({ lock });
      const gate = yield* Deferred.make<void>();
      const ran = yield* Ref.make(false);

      const holder = yield* keyed
        .withKeys(["c", "a", "c"], Deferred.await(gate))
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      const held = yield* keyed.size;
      assert.strictEqual(held, 2);

      // Opposite order: sorted acquisition makes it queue behind `a`, never hold `c` against it.
      const other = yield* keyed.withKeys(["c", "a"], Ref.set(ran, true)).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      const early = yield* Ref.get(ran);
      assert.isFalse(early);
      yield* keyed.withKey("b", Effect.void);

      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(holder);
      yield* Fiber.join(other);
      const late = yield* Ref.get(ran);
      assert.isTrue(late);
      const after = yield* keyed.size;
      assert.strictEqual(after, 0);
    }),
  );

  it.effect("shares permits, and an exclusive holder waits out every shared one", () =>
    Effect.gen(function* () {
      const keyed = KeyedLock.make<string>({ lock, permits: 3 });
      const gate = yield* Deferred.make<void>();
      const exclusiveRan = yield* Ref.make(false);

      const shared = yield* Deferred.await(gate).pipe(keyed.withPermits("v", 1), Effect.forkChild);
      yield* Effect.yieldNow;
      const another = yield* keyed.withPermitsIfAvailable("v", 1)(Effect.succeed("ran"));
      assert.deepStrictEqual(another, Option.some("ran"));

      const exclusive = yield* keyed
        .withKey("v", Ref.set(exclusiveRan, true))
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      const early = yield* Ref.get(exclusiveRan);
      assert.isFalse(early);
      const refused = yield* keyed.withPermitsIfAvailable("v", 3)(Effect.succeed("ran"));
      assert.isTrue(Option.isNone(refused));

      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(shared);
      yield* Fiber.join(exclusive);
      const late = yield* Ref.get(exclusiveRan);
      assert.isTrue(late);
      const after = yield* keyed.size;
      assert.strictEqual(after, 0);
    }),
  );
});
