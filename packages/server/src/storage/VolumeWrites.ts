import type { Ids } from "@alloco/contract";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Locks from "#ops/Locks.ts";
import { OperationBusy } from "#ops/OperationErrors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import type { StoreFailure } from "#store/StoreErrors.ts";

/** Direct writes a volume takes at once. An operation step waits for all of them to end. */
const DIRECT_WRITERS = 1024;

type Serial = typeof LockOrder.Locks.serialWrites;
export type SerialLease<S> = Lease.Locked<Serial, Ids.VolumeId, S>;
type Use<A, E, R> = Lease.Use<Serial, Ids.VolumeId, A, E, R>;

export class VolumeWrites extends Context.Service<VolumeWrites>()("alloco/storage/VolumeWrites", {
  make: Effect.gen(function* () {
    const readDb = yield* ReadDb;
    const gates = Lease.keyed(LockOrder.Locks.volumeWrites, { permits: DIRECT_WRITERS });
    const serials = Lease.keyed(LockOrder.Locks.serialWrites);

    /** Writes to a volume one at a time, or fails while an operation holds it. */
    function direct<A, E, R = never>(
      volume: Ids.VolumeId,
      write: Use<A, E, R>,
    ): Effect.Effect<A, E | OperationBusy | StoreFailure, NoInfer<R>>;
    function direct<A, E, R>(
      volume: Ids.VolumeId,
      write: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E | OperationBusy | StoreFailure, R>;
    function direct<A, E, R>(volume: Ids.VolumeId, write: Use<A, E, R> | Effect.Effect<A, E, R>) {
      const lock = Locks.volumeLock(volume);
      const busy = OperationBusy.make({ locks: [lock] });
      const held = readDb.read(
        ReadSql.use((sql) =>
          sql`SELECT count(*) AS count FROM operation_lock WHERE resource_key = ${lock}`.pipe(
            Rows.count,
          ),
        ),
      );
      const free = Effect.flatMap(held, (count) => (count > 0 ? Effect.fail(busy) : Effect.void));
      const written = serials.withKey<Ids.VolumeId, A, E | OperationBusy | StoreFailure, R>(
        volume,
        (locked) => Effect.andThen(free, Effect.isEffect(write) ? write : write(locked)),
      );
      return Effect.flatMap(
        gates.tryKey(volume, written),
        Option.match({ onNone: () => Effect.fail(busy), onSome: Effect.succeed }),
      );
    }

    return {
      direct,
      serialize: serials.withKey,
      /** Runs an operation's step alone: no direct write runs beside it. */
      exclusive: <A, E, R>(volume: Ids.VolumeId, step: Effect.Effect<A, E, R>) =>
        gates.withKey(volume, step),
    };
  }),
}) {}

export const layer = Layer.effect(VolumeWrites, VolumeWrites.make);
