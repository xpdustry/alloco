import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";

import * as DiskUsageCache from "./DiskUsageCache.ts";

describe("DiskUsageCache", () => {
  it.effect("deduplicates concurrent misses for the same directory", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const calls = yield* Ref.make(0);
      const cache = yield* DiskUsageCache.make(() =>
        Effect.gen(function* () {
          yield* Ref.update(calls, (n) => n + 1);
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(gate);
          return { bytesUsed: 4096, inodesUsed: 2, denseBytes: 4096 };
        }),
      );

      const first = yield* Effect.forkChild(cache.walk("/srv/vol_1"));
      yield* Deferred.await(started);
      const second = yield* Effect.forkChild(cache.walk("/srv/vol_1"));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);

      const [a, b] = yield* Effect.all([Fiber.join(first), Fiber.join(second)], {
        concurrency: "unbounded",
      });
      assert.deepStrictEqual(a, b);
      const count = yield* Ref.get(calls);
      assert.strictEqual(count, 1);
    }),
  );

  it.effect("does not let an invalidated in-flight measurement repopulate the cache", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const calls = yield* Ref.make(0);
      const cache = yield* DiskUsageCache.make(() =>
        Effect.gen(function* () {
          const n = yield* Ref.updateAndGet(calls, (count) => count + 1);
          if (n === 1) {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(gate);
            return { bytesUsed: 100, inodesUsed: 1, denseBytes: 100 };
          }
          return { bytesUsed: 200, inodesUsed: 2, denseBytes: 200 };
        }),
      );

      const inflight = yield* Effect.forkChild(cache.walk("/srv/vol_1"));
      yield* Deferred.await(started);
      yield* cache.invalidate("/srv/vol_1");
      yield* Deferred.succeed(gate, undefined);
      const old = yield* Fiber.join(inflight);
      assert.strictEqual(old.bytesUsed, 100);

      const fresh = yield* cache.walk("/srv/vol_1");
      assert.strictEqual(fresh.bytesUsed, 200);
      const count = yield* Ref.get(calls);
      assert.strictEqual(count, 2);
    }),
  );
});
