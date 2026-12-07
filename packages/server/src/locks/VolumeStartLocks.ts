/**
 * Serializes volume starts from pre-start safety checks through `docker start` (mount
 * establishment) so no durable volume lock is taken in between. Acquires volume IDs in sorted
 * order to prevent deadlocks.
 */
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as KeyedLock from "./KeyedLock.ts";
import * as LockOrder from "./LockOrder.ts";

interface Shape {
  readonly withVolumes: <A, E, R>(
    volumes: ReadonlyArray<string>,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /** Volume IDs currently held by an active start. */
  readonly held: Effect.Effect<ReadonlyArray<string>>;
  /** Volume IDs currently waited on by pending starts, updated on every change. */
  readonly waiting: Stream.Stream<ReadonlyArray<string>>;
}

export class VolumeStartLocks extends Context.Service<VolumeStartLocks, Shape>()(
  "alloco/locks/VolumeStartLocks",
) {}

const make = Effect.gen(function* () {
  const locks = KeyedLock.make<string>({ lock: LockOrder.Locks.volumeStart });
  const holding = new Set<string>();
  const waiters = new Map<string, number>();
  const waiting = yield* SubscriptionRef.make<ReadonlyArray<string>>([]);

  const mark = (volumes: ReadonlyArray<string>, held: boolean) =>
    Effect.sync(() => {
      for (const volume of volumes) {
        if (held) holding.add(volume);
        else holding.delete(volume);
      }
    });

  const wait = (volumes: ReadonlyArray<string>, delta: 1 | -1) =>
    Effect.suspend(() => {
      for (const volume of volumes) {
        const count = (waiters.get(volume) ?? 0) + delta;
        if (count > 0) waiters.set(volume, count);
        else waiters.delete(volume);
      }
      return SubscriptionRef.set(waiting, Arr.sort(Array.from(waiters.keys()), Str.Order));
    });

  const withVolumes: Shape["withVolumes"] = (volumes, effect) =>
    Effect.suspend(() => {
      const distinct = Arr.dedupe(volumes);
      let queued = true;
      const taken = Effect.suspend(() => {
        if (!queued) return Effect.void;
        queued = false;
        return wait(distinct, -1);
      });
      const marked = Effect.acquireUseRelease(
        Effect.andThen(taken, mark(distinct, true)),
        () => effect,
        () => mark(distinct, false),
      );
      return Effect.acquireUseRelease(
        wait(distinct, 1),
        () => locks.withKeys(distinct, marked),
        () => taken,
      );
    });

  return VolumeStartLocks.of({
    withVolumes,
    held: Effect.sync(() => Arr.sort(Array.from(holding), Str.Order)),
    waiting: SubscriptionRef.changes(waiting),
  });
});

export const layer = Layer.effect(VolumeStartLocks, make);
