import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import type { Measured } from "./DirectoryWalks.ts";
import type { DiskUsage } from "./HostResults.ts";

const DEFAULT_MAX_AGE_MS = 60_000;

interface Entry {
  readonly usage: DiskUsage;
  readonly generation: number;
}

/**
 * Caches per-directory disk usage walks with `Clock`-driven TTL. A monotonic generation counter
 * ensures an in-flight walk invalidated mid-run gets a zero TTL and never repopulates stale data.
 */
export const make = <E>(
  measure: (dir: string) => Effect.Effect<Measured, E>,
  defaultMaxAgeMs: number = DEFAULT_MAX_AGE_MS,
) =>
  Effect.suspend(() => {
    let generation = 0;
    return Effect.map(
      Cache.makeWith<string, Entry, E>(
        (dir) =>
          Effect.suspend(() => {
            const started = generation;
            return Effect.zipWith(Clock.currentTimeMillis, measure(dir), (now, measured) => ({
              usage: { ...measured, measuredAt: now },
              generation: started,
            }));
          }),
        {
          capacity: Number.MAX_SAFE_INTEGER,
          timeToLive: (exit) =>
            Exit.isSuccess(exit) && exit.value.generation === generation
              ? Duration.millis(defaultMaxAgeMs)
              : Duration.zero,
        },
      ),
      (cache) => ({
        walk: Effect.fn("Host.walkDiskUsage")(function* (
          dir: string,
          options?: { readonly maxAgeMs?: number },
        ) {
          const maxAge = options?.maxAgeMs ?? defaultMaxAgeMs;
          if (maxAge <= 0) {
            yield* Cache.invalidate(cache, dir);
            return (yield* Cache.get(cache, dir)).usage;
          }
          const entry = yield* Cache.get(cache, dir);
          if (maxAge >= defaultMaxAgeMs) return entry.usage;
          const now = yield* Clock.currentTimeMillis;
          if (now - entry.usage.measuredAt < maxAge) return entry.usage;
          yield* Cache.invalidate(cache, dir);
          return (yield* Cache.get(cache, dir)).usage;
        }),
        invalidate: (dir: string) =>
          Effect.suspend(() => {
            generation += 1;
            return Cache.invalidate(cache, dir);
          }),
      }),
    );
  });
