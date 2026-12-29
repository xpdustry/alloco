/**
 * Counts failed sign-ins in memory over fifteen minutes: per address and account, per address
 * (credential stuffing), and per account, high enough that locking someone else out is not cheap.
 */
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { LoginThrottled } from "./SystemErrors.ts";

export const ATTEMPTS = { pair: 5, address: 20, account: 50 };
const WINDOW_MS = 15 * 60 * 1000;
export const MAX_TRACKED = 30_000;

interface Failures {
  count: number;
  readonly endsAt: number;
}

const make = Effect.sync(() => {
  const tracked = new Map<string, Failures>();

  const failuresOf = (key: string, now: number): Failures => {
    const found = tracked.get(key);
    return found !== undefined && found.count > 0 && found.endsAt > now
      ? found
      : { count: 0, endsAt: now + WINDOW_MS };
  };

  /**
   * Runs `attempt` unless a window is full. It counts as failed while it runs, so attempts made
   * at the same time cannot pass the limit together; a success starts its pair over.
   */
  const guard = <A, E, R>(
    address: string,
    username: string,
    attempt: Effect.Effect<A, E, R>,
    isCredentialFailure: (error: E) => boolean,
  ): Effect.Effect<A, E | LoginThrottled, R> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        // Hashed, so a key has a fixed size whatever was typed.
        const account = Crypto.sha256Hex(username.trim().toLowerCase());
        const pair = `pair:${address}:${account}`;
        const windows = Arr.map(
          [
            [pair, ATTEMPTS.pair],
            [`address:${address}`, ATTEMPTS.address],
            [`account:${account}`, ATTEMPTS.account],
          ] as const,
          ([key, limit]) => ({ key, limit, failures: failuresOf(key, now) }),
        );
        const full = Arr.filter(windows, ({ failures, limit }) => failures.count >= limit);
        if (full.length > 0) {
          const endsAt = Math.max(...Arr.map(full, ({ failures }) => failures.endsAt));
          return yield* LoginThrottled.make({
            retryAfterSeconds: Math.ceil((endsAt - now) / 1000),
          });
        }
        for (const { key, failures } of windows) {
          failures.count += 1;
          tracked.delete(key);
          tracked.set(key, failures);
        }
        for (const oldest of tracked.keys()) {
          if (tracked.size <= MAX_TRACKED) break;
          tracked.delete(oldest);
        }
        const exit = yield* Effect.exit(restore(attempt));
        const refused =
          Exit.isFailure(exit) &&
          Option.exists(Cause.findErrorOption(exit.cause), isCredentialFailure);
        if (!refused) for (const { failures } of windows) failures.count -= 1;
        if (Exit.isSuccess(exit)) tracked.delete(pair);
        return yield* exit;
      }),
    );

  return { guard };
});

export class LoginThrottle extends Context.Service<LoginThrottle>()("alloco/system/LoginThrottle", {
  make,
}) {}

export const layer = Layer.effect(LoginThrottle, make);
