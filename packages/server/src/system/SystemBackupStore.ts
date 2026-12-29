/** Owns the directory of the `alloco.db` backups. A backup is listed only while both its files are there. */
import { type Ids, type System } from "@alloco/contract";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import type { Destination } from "#backups/store/BackupDestination.ts";
import { BackupStore } from "#backups/store/BackupStore.ts";
import { PRIVATE_DIRECTORY } from "#store/Preflight.ts";

import * as BackupManifests from "./BackupManifests.ts";
import { SystemBackupFailed } from "./SystemErrors.ts";

/** Host paths stay in the `cause`, which only the log shows. */
export const failed = (error: { readonly _tag: string }) =>
  SystemBackupFailed.make({
    detail: "The system backup could not be completed. Check the node logs for details.",
    cause: error,
  });

export const open = Effect.fn("SystemBackupStore.open")(function* (root: string) {
  const store = yield* BackupStore;
  const fs = yield* FileSystem.FileSystem;
  const files = yield* Spans.services<FileSystem.FileSystem | Path.Path>();
  const destination: Destination = { kind: "local", root };

  /** Newest first. One pruned since the listing is left out, like one that is damaged. */
  const manifests = BackupManifests.readLocal(root).pipe(
    Effect.tap(({ broken }) =>
      broken.length === 0
        ? Effect.void
        : Effect.logWarning("system backups are unreadable or lost their copy", broken),
    ),
    Effect.mapBoth({ onSuccess: (found) => found.manifests, onFailure: failed }),
    Effect.provideContext(files),
  );

  /** Keeps the database at `file` as backup `id`, its manifest last. */
  const keep = Effect.fn("SystemBackupStore.keep")(function* (
    id: Ids.SystemBackupId,
    kind: System.SystemBackupKind,
    file: string,
  ) {
    yield* fs.makeDirectory(root, { recursive: true, mode: PRIVATE_DIRECTORY });
    const object = BackupManifests.databaseKey(id);
    const createdAt = yield* Clock.currentTimeMillis;
    const { bytes: sizeBytes, sha256 } = yield* store.put(destination, object, fs.stream(file));
    const manifest: BackupManifests.Manifest = { id, kind, createdAt, sizeBytes, sha256, object };
    yield* BackupManifests.encode(manifest).pipe(
      Effect.map((text) => new TextEncoder().encode(text)),
      Effect.flatMap((text) => store.put(destination, BackupManifests.manifestKey(id), text)),
      Effect.onError(() => Effect.ignore(store.remove(destination, object))),
    );
    return manifest;
  }, Effect.mapError(failed));

  /** The copy goes first, so a removal that fails still lists the backup for another try. */
  const drop = ({ id, object }: BackupManifests.Manifest) =>
    store
      .remove(destination, object)
      .pipe(
        Effect.andThen(store.remove(destination, BackupManifests.manifestKey(id))),
        Effect.mapError(failed),
      );

  return { destination, manifests, keep, drop };
});
