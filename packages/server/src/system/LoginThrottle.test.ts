import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { ATTEMPTS, layer, LoginThrottle, MAX_TRACKED } from "./LoginThrottle.ts";

const HOME = "198.51.100.7";
const AWAY = "203.0.113.9";

/** What signing in answers: `wrong` or `ok` when it was tried, otherwise the seconds to wait. */
const signIn = (address: string, username: string, attempt: Effect.Effect<"ok", "wrong">) =>
  Effect.flatMap(LoginThrottle, (throttle) =>
    throttle.guard(address, username, attempt, (error) => error === "wrong"),
  ).pipe(
    Effect.catch((error) => Effect.succeed(error === "wrong" ? error : error.retryAfterSeconds)),
  );

const fail = (address: string, username: string) => signIn(address, username, Effect.fail("wrong"));
/** That signing in with the right password answers `expected`. */
const answers = (address: string, username: string, expected: "ok" | number) =>
  Effect.map(signIn(address, username, Effect.succeed("ok")), (answer) =>
    assert.strictEqual(answer, expected),
  );

const failTimes = (
  times: number,
  address: (n: number) => string,
  username: (n: number) => string,
) =>
  Effect.forEach(
    Arr.range(1, times),
    (n) =>
      Effect.map(fail(address(n), username(n)), (answer) => assert.strictEqual(answer, "wrong")),
    { concurrency: 1 },
  );

describe("system/LoginThrottle", () => {
  it.effect("locks one address out of one account until its window ends", () =>
    Effect.gen(function* () {
      const home = () => HOME;
      yield* failTimes(ATTEMPTS.pair - 1, home, () => "piper");
      yield* answers(HOME, "piper", "ok");
      yield* failTimes(ATTEMPTS.pair - 1, home, () => "piper");
      yield* TestClock.adjust("5 minutes");
      yield* failTimes(1, home, () => "Piper ");
      // The window runs from the first failure, not the last.
      yield* answers(HOME, "piper", 10 * 60);
      yield* answers(HOME, "someone", "ok");
      yield* answers(AWAY, "piper", "ok");
      yield* TestClock.adjust("10 minutes");
      yield* answers(HOME, "piper", "ok");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("holds an address trying many accounts, and an account tried from many addresses", () =>
    Effect.gen(function* () {
      yield* failTimes(
        ATTEMPTS.address - 1,
        () => HOME,
        (n) => `guess-${n}`,
      );
      yield* answers(HOME, "own", "ok");
      yield* failTimes(
        1,
        () => HOME,
        () => "last-guess",
      );
      yield* answers(HOME, "never-tried", 15 * 60);
      yield* answers(AWAY, "never-tried", "ok");

      yield* failTimes(
        ATTEMPTS.account,
        (n) => `10.0.0.${n}`,
        () => "piper",
      );
      yield* answers(AWAY, "piper", 15 * 60);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("forgets the least recently failed windows past its bound", () =>
    Effect.gen(function* () {
      yield* failTimes(
        ATTEMPTS.pair,
        () => HOME,
        () => "piper",
      );
      yield* answers(HOME, "piper", 15 * 60);
      // Each fills three windows of its own.
      const others = (count: number, prefix: string) =>
        Effect.forEach(
          Arr.range(1, count),
          (n) => signIn(`${prefix}.${n}`, `${prefix}.${n}`, Effect.fail("wrong")),
          { concurrency: 1, discard: true },
        );
      yield* others(MAX_TRACKED / 3 - 1, "a");
      yield* answers(HOME, "piper", 15 * 60);
      yield* others(1, "b");
      yield* answers(HOME, "piper", "ok");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("does not let attempts made at the same time pass the limit together", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const attempt = Effect.andThen(Deferred.await(release), Effect.fail("wrong" as const));
      const fibers = yield* Effect.forEach(
        Arr.range(1, ATTEMPTS.pair + 3),
        () => Effect.forkChild(signIn(HOME, "piper", attempt), { startImmediately: true }),
        { concurrency: 1 },
      );
      yield* Deferred.succeed(release, undefined);
      const found = yield* Effect.forEach(fibers, Fiber.join, { concurrency: "unbounded" });
      assert.lengthOf(
        Arr.filter(found, (answer) => answer === "wrong"),
        ATTEMPTS.pair,
      );
    }).pipe(Effect.provide(layer)),
  );
});
