/**
 * Serializes volume starts from pre-start safety checks through the engine's start (mount
 * establishment) so no durable volume lock is taken in between. Acquires volume IDs in sorted
 * order to prevent deadlocks.
 */
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Lease from "./Lease.ts";
import * as LockOrder from "./LockOrder.ts";

interface Shape {
  readonly withVolumes: <A, E, R>(
    volumes: ReadonlyArray<string>,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /** `withVolumes` if no start holds or waits for any of the volumes now, `None` otherwise. */
  readonly tryVolumes: <A, E, R>(
    volumes: ReadonlyArray<string>,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  /** Volume IDs currently held by an active start. */
  readonly held: Effect.Effect<ReadonlyArray<string>>;
  /** Volume IDs currently waited on by pending starts, updated on every change. */
  readonly waiting: Stream.Stream<ReadonlyArray<string>>;
}

export class VolumeStartLocks extends Context.Service<VolumeStartLocks, Shape>()(
  "alloco/locks/VolumeStartLocks",
) {}

const make = Effect.gen(function* () {
  const locks = Lease.keyed(LockOrder.Locks.volumeStart);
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

  const marked = <A, E, R>(volumes: ReadonlyArray<string>, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      mark(volumes, true),
      () => effect,
      () => mark(volumes, false),
    );

  const withVolumes: Shape["withVolumes"] = (volumes, effect) =>
    Effect.suspend(() => {
      const distinct = Arr.dedupe(volumes);
      let queued = true;
      const taken = Effect.suspend(() => {
        if (!queued) return Effect.void;
        queued = false;
        return wait(distinct, -1);
      });
      return Effect.acquireUseRelease(
        wait(distinct, 1),
        () => locks.withKeys(distinct, Effect.andThen(taken, marked(distinct, effect))),
        () => taken,
      );
    });

  const tryVolumes: Shape["tryVolumes"] = <A, E, R>(
    volumes: ReadonlyArray<string>,
    effect: Effect.Effect<A, E, R>,
  ) => {
    const distinct = Arr.dedupe(volumes);
    return Arr.reduceRight(
      Arr.sort(distinct, Str.Order),
      Effect.asSome(marked(distinct, effect)),
      (inner, volume) => Effect.map(locks.tryKey(volume, inner), Option.flatten),
    );
  };

  return VolumeStartLocks.of({
    withVolumes,
    tryVolumes,
    held: Effect.sync(() => Arr.sort(Array.from(holding), Str.Order)),
    waiting: SubscriptionRef.changes(waiting),
  });
});

export const layer = Layer.effect(VolumeStartLocks, make);
