/**
 * The login throttle's windows: one starts at its first failure and ends on time however many
 * failures follow, and a success starts the address-and-account count over.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { LoginThrottle, layer } from "./LoginThrottle.ts";

const WIDE = { attempts: 1_000, windowMs: 60_000 };
const PAIR = { attempts: 2, windowMs: 1_000 };
const ADDRESS = "192.0.2.1";

const throttled = Effect.flatMap(LoginThrottle, (throttle) =>
  Effect.isFailure(throttle.check(ADDRESS, "bob")),
);

describe("system/LoginThrottle windows", () => {
  it.effect("ends a window a time after its first failure, not its last", () =>
    Effect.gen(function* () {
      const throttle = yield* LoginThrottle;
      yield* throttle.failed(ADDRESS, "bob");
      yield* TestClock.adjust("900 millis");
      yield* throttle.failed(ADDRESS, "bob");
      const during = yield* throttled;
      yield* TestClock.adjust("101 millis");
      const after = yield* throttled;
      assert.deepStrictEqual([during, after], [true, false]);
    }).pipe(Effect.provide(layer({ pair: PAIR, ip: WIDE, username: WIDE }))),
  );

  it.effect("starts the address's count for an account over once it signs in", () =>
    Effect.gen(function* () {
      const throttle = yield* LoginThrottle;
      yield* throttle.failed(ADDRESS, "bob");
      yield* throttle.guard(ADDRESS, "bob", Effect.void, () => true);
      yield* throttle.failed(ADDRESS, "bob");
      const after = yield* throttled;
      assert.isFalse(after);
    }).pipe(Effect.provide(layer({ pair: PAIR, ip: WIDE, username: WIDE }))),
  );
});
