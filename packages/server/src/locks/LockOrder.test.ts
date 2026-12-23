import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as KeyedLock from "./KeyedLock.ts";
import * as Lease from "./Lease.ts";
import * as LockOrder from "./LockOrder.ts";

const outerLock = { name: "test.outer", rank: 1 } as const;
const keyedLock = { name: "test.keyed", rank: 2 } as const;
const innerLock = { name: "test.inner", rank: 3 } as const;

/** The violation an exit died with, if it died of one. */
const violationOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) return undefined;
  const defect = Cause.squash(exit.cause);
  return typeof defect === "string" ? defect : undefined;
};

describe("LockOrder", () => {
  it("ranks every lock of the process apart and contiguously", () => {
    const ranks = Object.values(LockOrder.Locks).map((lock) => lock.rank);
    assert.deepStrictEqual(
      ranks,
      Array.from({ length: ranks.length }, (_, i) => i + 1),
    );
  });

  it.effect("takes outer then inner, and holds neither once a section ends", () =>
    Effect.gen(function* () {
      const outer = yield* Lease.mutex(outerLock);
      const inner = yield* Lease.mutex(innerLock);
      const nested = yield* outer.use(() => inner.use(() => Effect.succeed("ran")));
      assert.strictEqual(nested, "ran");

      const failed = yield* Effect.exit(inner.use(() => Effect.fail("boom")));
      assert.isTrue(Exit.isFailure(failed));
      yield* outer.use(() => Effect.void);

      const interrupted = yield* Effect.gen(function* () {
        const timedOut = yield* inner
          .use(() => Effect.never)
          .pipe(Effect.timeoutOption("1 second"));
        yield* outer.use(() => Effect.void);
        return timedOut;
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      const timedOut = yield* Fiber.join(interrupted);
      assert.isTrue(timedOut._tag === "None");
    }),
  );

  it.effect("dies taking an outer lock under an inner one, naming both", () =>
    Effect.gen(function* () {
      const outer = yield* Lease.mutex(outerLock);
      const inner = yield* Lease.mutex(innerLock, "unit_1");
      const ran = yield* Effect.exit(inner.use(() => outer.use(() => Effect.void)));
      assert.strictEqual(
        violationOf(ran),
        "lock order violation: taking test.outer (rank 1) while holding test.inner (rank 3, key" +
          " unit_1) (held: test.inner (rank 3, key unit_1)); take locks in ascending rank",
      );
    }),
  );

  it.effect("dies taking another lock of a held rank", () =>
    Effect.gen(function* () {
      const one = yield* Lease.mutex(innerLock);
      const other = yield* Lease.mutex({ name: "test.twin", rank: innerLock.rank } as const);
      const ran = yield* Effect.exit(one.use(() => other.use(() => Effect.void)));
      assert.include(violationOf(ran), "taking test.twin (rank 3) while holding test.inner");
    }),
  );

  it.effect("takes many keys of one lock only in ascending order, never one twice", () =>
    Effect.gen(function* () {
      const keyed = KeyedLock.make<string>({ lock: keyedLock });
      const inner = yield* Lease.mutex(innerLock);

      const sorted = yield* keyed.withKeys(
        ["c", "a", "b"],
        inner.use(() => Effect.succeed(3)),
      );
      assert.strictEqual(sorted, 3);
      yield* keyed.withKey("a", keyed.withKey("b", Effect.void));

      const unsorted = yield* Effect.exit(keyed.withKey("b", keyed.withKey("a", Effect.void)));
      assert.include(
        violationOf(unsorted),
        "taking test.keyed (rank 2, key a) while holding test.keyed (rank 2, key b)",
      );
      // Uncontended, it would wait on itself forever: the check refuses before waiting.
      const reentered = yield* Effect.exit(keyed.withKey("a", keyed.withKey("a", Effect.void)));
      assert.include(
        violationOf(reentered),
        "taking test.keyed (rank 2, key a) while holding test.keyed (rank 2, key a)",
      );
      const outer = Lease.mutexUnsafe(outerLock);
      const tried = yield* outer
        .use(() => Effect.void)
        .pipe(keyed.withPermitsIfAvailable("a", 1), Effect.exit);
      assert.include(violationOf(tried), "taking test.outer (rank 1) while holding test.keyed");
      // When the permit is unavailable, try-acquire returns None rather than tripping rank checks.
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* keyed
        .withKey("a", Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(release)))
        .pipe(Effect.forkDetach);
      yield* Deferred.await(held);
      const busy = yield* inner.use(() => keyed.withPermitsIfAvailable("a", 1)(Effect.void));
      assert.strictEqual(busy._tag, "None");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      const idle = yield* keyed.size;
      assert.strictEqual(idle, 0);
    }),
  );

  it.effect("forks children holding what their parent holds, and detached fibers nothing", () =>
    Effect.gen(function* () {
      const outer = yield* Lease.mutex(outerLock);
      const inner = yield* Lease.mutex(innerLock);
      const forked = yield* Deferred.make<Fiber.Fiber<void>>();
      const background = yield* Deferred.make<Fiber.Fiber<void>>();
      yield* inner.use(() =>
        Effect.gen(function* () {
          const inheriting = yield* outer.use(() => Effect.void).pipe(Effect.forkDetach);
          yield* Deferred.succeed(forked, inheriting);
          const detached = yield* outer
            .use(() => Effect.void)
            .pipe(LockOrder.detached, Effect.forkDetach);
          yield* Deferred.succeed(background, detached);
        }),
      );
      const inherited = yield* Effect.flatMap(Deferred.await(forked), Fiber.await);
      assert.include(violationOf(inherited), "taking test.outer (rank 1) while holding test.inner");
      const free = yield* Effect.flatMap(Deferred.await(background), Fiber.await);
      assert.isTrue(Exit.isSuccess(free));
    }),
  );
});
