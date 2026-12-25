/** Owns the system backup destination. Only the writer sees stable reads and mutations. */
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { Body, Destination, Written } from "#backups/store/BackupDestination.ts";
import { BackupStore } from "#backups/store/BackupStore.ts";

import { decode as decodeManifest, type Manifest } from "./BackupManifests.ts";
import { SystemBackupFailed } from "./SystemErrors.ts";

/**
 * Wraps a backup failure with an operator-safe `detail` and keeps the raw error as `cause` for
 * server logs. Host filesystem and store errors stay in the log so raw host paths do not leak in
 * API responses.
 */
export const failed = (error: { readonly _tag: string }) =>
  SystemBackupFailed.make({
    detail: "The system backup could not be completed. Check the node logs for details.",
    cause: error,
  });

export type Reader<R> = (
  key: string,
) => Effect.Effect<Option.Option<Manifest>, SystemBackupFailed, R>;

export interface Writer<S> {
  readonly readManifest: (key: string) => Effect.Effect<Manifest, SystemBackupFailed, S>;
  readonly put: (
    key: string,
    body: Body<SystemBackupFailed>,
  ) => Effect.Effect<Written, SystemBackupFailed, S>;
  readonly remove: (key: string) => Effect.Effect<void, SystemBackupFailed, S>;
}

/** Keep the raw store here. Only the writer can rely on a listed manifest still being there. */
export const openStore = Effect.fn("SystemBackups.openStore")(function* (destination: Destination) {
  const raw = yield* BackupStore;
  const taking = yield* Lease.mutex(LockOrder.Locks.systemBackup);
  const read = Effect.fn("SystemBackups.readManifest")(function* (key: string) {
    const bytes = yield* Stream.mkUint8Array(raw.get(destination, key));
    return yield* decodeManifest(new TextDecoder().decode(bytes));
  });
  // Lists never wait behind a backup. A manifest pruned since the listing counts as never listed.
  const readManifest: Reader<never> = (key) =>
    read(key).pipe(
      Effect.asSome,
      Effect.catchTags({ BackupNotFound: () => Effect.succeedNone }),
      Effect.mapError(failed),
    );

  const withLock = <A, E>(
    use: <S extends Lease.Lifetime>(writer: Writer<S>) => Effect.Effect<A, E, S>,
  ) =>
    taking.use((lease) =>
      use({
        readManifest: (key) => Effect.andThen(lease.value, read(key)).pipe(Effect.mapError(failed)),
        put: (key, body) =>
          Effect.andThen(lease.value, raw.put(destination, key, body)).pipe(
            Effect.mapError((error) =>
              error._tag === "SystemBackupFailed" ? error : failed(error),
            ),
          ),
        remove: (key) =>
          Effect.andThen(lease.value, raw.remove(destination, key)).pipe(Effect.mapError(failed)),
      }),
    );

  return { list: raw.list(destination), readManifest, withLock };
});
