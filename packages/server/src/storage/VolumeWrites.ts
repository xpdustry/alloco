/**
 * Coordinates direct volume writes (Files saves, mkdirs, uploads) against operation steps holding
 * a volume lock (backups, restores, file-helper workers).
 *
 * Direct writes fail with `OperationBusy` while an operation holds `vol:<id>`. Exclusive operation
 * steps wait for in-flight direct writes to drain before touching disk. Direct writes under soft
 * quotas serialize per volume so concurrent writes cannot double-spend quota headroom.
 */
import type { Ids } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as KeyedLock from "#locks/KeyedLock.ts";
import * as LockOrder from "#locks/LockOrder.ts";
import { OperationBusy } from "#ops/Errors.ts";
import * as Locks from "#ops/Locks.ts";
import type { StoreFailure } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";

/** Semaphore permits per volume; an exclusive operation step acquires all of them to drain direct writes. */
const DIRECT_WRITERS = 1024;

const HolderRow = Schema.Struct({ operation_id: Schema.String });

interface DirectOptions {
  /** Serializes against other `serial` direct writes on the same volume. */
  readonly serial?: boolean;
}

interface Shape {
  /** Runs `write` unless an operation holds the volume lock or an exclusive step is active. */
  readonly direct: <A, E, R>(
    volume: Ids.VolumeId,
    write: Effect.Effect<A, E, R>,
    options?: DirectOptions,
  ) => Effect.Effect<A, E | OperationBusy | StoreFailure, R>;
  /**
   * Serializes with `direct(..., { serial: true })` without blocking on operations; used for
   * upload reservations and soft-quota room checks.
   */
  readonly serialize: <A, E, R>(
    volume: Ids.VolumeId,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /** Waits for all in-flight direct writes to finish while holding the volume lock. */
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
  const gates = KeyedLock.make<Ids.VolumeId>({
    lock: LockOrder.Locks.volumeWrites,
    permits: DIRECT_WRITERS,
  });
  const serials = KeyedLock.make<Ids.VolumeId>({ lock: LockOrder.Locks.serialWrites });

  const busy = (volume: Ids.VolumeId) => OperationBusy.make({ locks: [Locks.volumeLock(volume)] });

  const direct = Effect.fn("VolumeWrites.direct")(function* <A, E, R>(
    volume: Ids.VolumeId,
    write: Effect.Effect<A, E, R>,
    options?: DirectOptions,
  ): Effect.fn.Return<A, E | OperationBusy | StoreFailure, R> {
    const unlocked = Effect.gen(function* () {
      const held = yield* readDb.read(
        SqlClient.SqlClient.use((sql) =>
          sql`
            SELECT operation_id FROM operation_locks
            WHERE resource_key = ${Locks.volumeLock(volume)}
          `.pipe(Rows.all(HolderRow)),
        ),
      );
      if (held.length > 0) return yield* busy(volume);
      return yield* write;
    });
    const ran = yield* (
      options?.serial === true ? serials.withKey(volume, unlocked) : unlocked
    ).pipe(gates.withPermitsIfAvailable(volume, 1));
    if (Option.isNone(ran)) return yield* busy(volume);
    return ran.value;
  });

  const serialize: Shape["serialize"] = (volume, effect) => serials.withKey(volume, effect);

  const exclusive: Shape["exclusive"] = (volume, step) => gates.withKey(volume, step);

  return VolumeWrites.of({ direct, serialize, exclusive });
});

export const layer = Layer.effect(VolumeWrites, make());
