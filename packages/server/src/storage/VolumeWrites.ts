import type { Ids } from "@alloco/contract";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Locks from "#ops/Locks.ts";
import { OperationBusy } from "#ops/OperationErrors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import type { StoreFailure } from "#store/StoreErrors.ts";

/** Semaphore permits per volume; an exclusive operation step acquires all of them to drain direct writes. */
const DIRECT_WRITERS = 1024;

const HolderRow = Schema.Struct({ operation_id: Schema.String });

type Serial = typeof LockOrder.Locks.serialWrites;
export type SerialLease<S> = Lease.Locked<Serial, Ids.VolumeId, S>;
type SerialUse<A, E, R> = Lease.Use<Serial, Ids.VolumeId, A, E, R>;

interface DirectOptions {
  readonly serial?: boolean;
}

interface Shape {
  readonly direct: {
    <A, E, R = never>(
      volume: Ids.VolumeId,
      use: SerialUse<A, E, R>,
      options: { readonly serial: true },
    ): Effect.Effect<A, E | OperationBusy | StoreFailure, NoInfer<R>>;
    <A, E, R>(
      volume: Ids.VolumeId,
      write: Effect.Effect<A, E, R>,
      options?: DirectOptions,
    ): Effect.Effect<A, E | OperationBusy | StoreFailure, R>;
  };
  readonly serialize: {
    <A, E, R = never>(
      volume: Ids.VolumeId,
      use: SerialUse<A, E, R>,
    ): Effect.Effect<A, E, NoInfer<R>>;
    <A, E, R>(volume: Ids.VolumeId, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  };
  readonly exclusive: <A, E, R>(
    volume: Ids.VolumeId,
    step: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}

export class VolumeWrites extends Context.Service<VolumeWrites, Shape>()(
  "alloco/storage/VolumeWrites",
) {}

const make = Effect.fn("VolumeWrites.make")(function* () {
  const readDb = yield* ReadDb;
  const gates = Lease.keyed(LockOrder.Locks.volumeWrites, { permits: DIRECT_WRITERS });
  const serials = Lease.keyed(LockOrder.Locks.serialWrites);

  const busy = (volume: Ids.VolumeId) => OperationBusy.make({ locks: [Locks.volumeLock(volume)] });

  const direct = Effect.fn("VolumeWrites.direct")(function* <A, E, R>(
    volume: Ids.VolumeId,
    write: Effect.Effect<A, E, R> | SerialUse<A, E, R>,
    options?: DirectOptions,
  ): Effect.fn.Return<A, E | OperationBusy | StoreFailure, R> {
    const unlocked = Effect.gen(function* () {
      const held = yield* readDb.read(
        ReadSql.use((sql) =>
          sql`
            SELECT operation_id FROM operation_lock
            WHERE resource_key = ${Locks.volumeLock(volume)}
          `.pipe(Rows.all(HolderRow)),
        ),
      );
      if (held.length > 0) return yield* busy(volume);
    });
    const guarded = Effect.isEffect(write)
      ? Effect.andThen(unlocked, write)
      : serials.withKey<Ids.VolumeId, A, E | OperationBusy | StoreFailure, R>(volume, (locked) =>
          Effect.andThen(unlocked, () => write(locked)),
        );
    const ran = yield* gates.tryKey(
      volume,
      options?.serial === true && Effect.isEffect(write)
        ? serials.withKey(volume, guarded)
        : guarded,
    );
    if (Option.isNone(ran)) return yield* busy(volume);
    return ran.value;
  });

  const exclusive: Shape["exclusive"] = (volume, step) => gates.withKey(volume, step);

  return VolumeWrites.of({ direct, serialize: serials.withKey, exclusive });
});

export const layer = Layer.effect(VolumeWrites, make());
