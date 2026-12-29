/**
 * Held from a server start's volume checks until the engine mounted them, so no operation takes a
 * volume's durable lock in between.
 */
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Str from "effect/String";

import * as Lease from "./Lease.ts";
import * as LockOrder from "./LockOrder.ts";

const make = Effect.sync(() => {
  const locks = Lease.keyed(LockOrder.Locks.volumeStart);

  const withVolumes = <A, E, R>(
    volumes: ReadonlyArray<string>,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => locks.withKeys(volumes, effect);

  /** `withVolumes` if every volume is free now, `None` otherwise. */
  const tryVolumes = <A, E, R>(volumes: ReadonlyArray<string>, effect: Effect.Effect<A, E, R>) =>
    Arr.reduceRight(
      Arr.sort(Arr.dedupe(volumes), Str.Order),
      Effect.asSome(effect),
      (inner, volume) => Effect.map(locks.tryKey(volume, inner), Option.flatten),
    );

  return { withVolumes, tryVolumes };
});

export class VolumeStartLocks extends Context.Service<VolumeStartLocks>()(
  "alloco/locks/VolumeStartLocks",
  { make },
) {}

export const layer = Layer.effect(VolumeStartLocks, make);
