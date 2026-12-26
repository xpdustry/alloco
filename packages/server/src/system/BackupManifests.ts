/** Describes an `alloco.db` backup (`<id>.json` beside `<id>.db`), read by the backup store and `alloco recover`. */
import { Ids, type System } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

export const SUFFIX = ".json";

export const Manifest = Schema.Struct({
  id: Ids.SystemBackupId,
  kind: Schema.Literals(["manual", "scheduled"]),
  createdAt: Schema.Int,
  sizeBytes: Schema.Int,
  sha256: Schema.String,
  /** Storage key of the database backup file. */
  object: Schema.String,
});
export type Manifest = typeof Manifest.Type;

const ManifestJson = Schema.fromJsonString(Manifest);
export const decode = Schema.decodeUnknownEffect(ManifestJson);
export const encode = Schema.encodeEffect(ManifestJson);
export const isBackupId = Schema.is(Ids.SystemBackupId);

export const isManifestKey = (key: string) =>
  Str.endsWith(SUFFIX)(key) && isBackupId(Str.slice(0, -SUFFIX.length)(key));

export const wireOf = (manifest: Manifest): System.SystemBackup => ({
  id: manifest.id,
  kind: manifest.kind,
  createdAt: DateTime.makeUnsafe(manifest.createdAt),
  sizeBytes: manifest.sizeBytes,
  sha256: manifest.sha256,
});

export const newestFirst = Order.flip(
  Order.combine(
    Order.mapInput(Order.Number, (backup: Manifest) => backup.createdAt),
    Order.mapInput(Order.String, (backup: Manifest) => backup.id),
  ),
);

export const readLocal = Effect.fn("BackupManifests.readLocal")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(dir))) return { manifests: [], unreadable: [] };
  const entries = yield* fs.readDirectory(dir);
  const [manifests, unreadable] = yield* Effect.partition(
    Arr.filter(entries, isManifestKey),
    (name) =>
      fs.readFileString(path.join(dir, name)).pipe(
        Effect.flatMap(decode),
        Effect.mapError(() => name),
      ),
    { concurrency: 4 },
  );
  return { manifests: Arr.sort(manifests, newestFirst), unreadable };
});
