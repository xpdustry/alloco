/**
 * Tracks failed sign-ins in memory across three concurrent windows: per IP+account pair, per IP
 * (credential stuffing), and per account (highest ceiling to avoid cheap remote lockout).
 * Throttled requests fail before password derivation, and account keys are hashed to fixed size.
 */
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Str from "effect/String";

import { LoginThrottled } from "./SystemErrors.ts";

interface Shape {
  /** Fails with `LoginThrottled` while any window covering `ip` and `username` is full. */
  readonly check: (ip: string, username: string) => Effect.Effect<void, LoginThrottled>;
  readonly failed: (ip: string, username: string) => Effect.Effect<void>;
  /** Clears only the `(ip, username)` pair window after a successful sign-in. */
  readonly succeeded: (ip: string, username: string) => Effect.Effect<void>;
  /**
   * Reserves capacity across all three windows before `attempt` runs so concurrent callers cannot
   * bypass limits while hashing, then releases atomically with success or failure updates.
   */
  readonly guard: <A, E, R>(
    ip: string,
    username: string,
    attempt: Effect.Effect<A, E, R>,
    isCredentialFailure: (error: E) => boolean,
  ) => Effect.Effect<A, E | LoginThrottled, R>;
}

export class LoginThrottle extends Context.Service<LoginThrottle, Shape>()(
  "alloco/system/LoginThrottle",
) {}

export interface Limit {
  readonly attempts: number;
  readonly windowMs: number;
}

export interface Options {
  readonly pair?: Limit;
  readonly ip?: Limit;
  readonly username?: Limit;
  /** Maximum tracked keys per window; evicts least-recently-failed keys first. */
  readonly maxEntries?: number;
}

const FIFTEEN_MINUTES = 15 * 60 * 1000;
export const DEFAULTS = {
  pair: { attempts: 5, windowMs: FIFTEEN_MINUTES },
  ip: { attempts: 20, windowMs: FIFTEEN_MINUTES },
  username: { attempts: 50, windowMs: FIFTEEN_MINUTES },
  maxEntries: 10_000,
} as const;

interface Count {
  readonly failures: number;
  readonly endsAt: number;
}

const windowOf = (limit: Limit, maxEntries: number) => {
  const counts = new Map<string, Count>();
  const inFlight = new Map<string, number>();
  const live = (key: string, now: number) => {
    const count = counts.get(key);
    if (count === undefined || count.endsAt > now) return count;
    counts.delete(key);
    return undefined;
  };
  return {
    retryAfterMs: (key: string, now: number) => {
      const count = live(key, now);
      const active = inFlight.get(key) ?? 0;
      if ((count?.failures ?? 0) + active < limit.attempts) return 0;
      return count !== undefined ? count.endsAt - now : 1000;
    },
    acquire: (key: string) => {
      inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
    },
    release: (key: string) => {
      const next = (inFlight.get(key) ?? 0) - 1;
      if (next <= 0) inFlight.delete(key);
      else inFlight.set(key, next);
    },
    fail: (key: string, now: number) => {
      const count = live(key, now);
      counts.delete(key);
      counts.set(key, {
        failures: (count?.failures ?? 0) + 1,
        endsAt: count?.endsAt ?? now + limit.windowMs,
      });
      if (counts.size > maxEntries) {
        const oldest = counts.keys().next();
        if (oldest.done !== true) counts.delete(oldest.value);
      }
    },
    clear: (key: string) => {
      counts.delete(key);
    },
  };
};

/** Hashes the trimmed, lowercased username so keys have fixed size and case/padding variants share one bucket. */
const keysOf = (address: string, name: string) => {
  const account = Crypto.sha256Hex(Str.toLowerCase(Str.trim(name)));
  return { pair: `${address}\u0000${account}`, ip: address, username: account };
};

const make = (options: Options = {}) => {
  const maxEntries = options.maxEntries ?? DEFAULTS.maxEntries;
  const pair = windowOf(options.pair ?? DEFAULTS.pair, maxEntries);
  const ip = windowOf(options.ip ?? DEFAULTS.ip, maxEntries);
  const username = windowOf(options.username ?? DEFAULTS.username, maxEntries);

  const waitFor = (
    key: { readonly pair: string; readonly ip: string; readonly username: string },
    now: number,
  ) =>
    Math.max(
      pair.retryAfterMs(key.pair, now),
      ip.retryAfterMs(key.ip, now),
      username.retryAfterMs(key.username, now),
    );

  const check: Shape["check"] = (address, name) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => {
      const waitMs = waitFor(keysOf(address, name), now);
      return waitMs <= 0
        ? Effect.void
        : Effect.fail(LoginThrottled.make({ retryAfterSeconds: Math.ceil(waitMs / 1000) }));
    });

  const failed: Shape["failed"] = (address, name) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      const key = keysOf(address, name);
      pair.fail(key.pair, now);
      ip.fail(key.ip, now);
      username.fail(key.username, now);
    });

  const succeeded: Shape["succeeded"] = (address, name) =>
    Effect.sync(() => pair.clear(keysOf(address, name).pair));

  const guard: Shape["guard"] = (address, name, attempt, isCredentialFailure) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const key = keysOf(address, name);
        const waitMs = waitFor(key, now);
        if (waitMs > 0) {
          return yield* LoginThrottled.make({ retryAfterSeconds: Math.ceil(waitMs / 1000) });
        }
        pair.acquire(key.pair);
        ip.acquire(key.ip);
        username.acquire(key.username);
        const exit = yield* Effect.exit(restore(attempt));
        const finished = yield* Clock.currentTimeMillis;
        if (Exit.isSuccess(exit)) {
          pair.release(key.pair);
          ip.release(key.ip);
          username.release(key.username);
          pair.clear(key.pair);
          return exit.value;
        }
        const failure = Cause.findErrorOption(exit.cause);
        if (Option.isSome(failure) && isCredentialFailure(failure.value)) {
          pair.fail(key.pair, finished);
          ip.fail(key.ip, finished);
          username.fail(key.username, finished);
        }
        pair.release(key.pair);
        ip.release(key.ip);
        username.release(key.username);
        return yield* Effect.failCause(exit.cause);
      }),
    );

  return LoginThrottle.of({ check, failed, succeeded, guard });
};

export const layer = (options?: Options) =>
  Layer.effect(
    LoginThrottle,
    Effect.sync(() => make(options)),
  );
