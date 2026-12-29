/** Describes an `alloco.db` backup: `<id>.json` beside `<id>.db`, on the node and in the bucket. */
import { Ids, type System } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const Manifest = Schema.Struct({
  id: Ids.SystemBackupId,
  kind: Schema.Literals(["manual", "scheduled"]),
  createdAt: Schema.Int,
  sizeBytes: Schema.Int,
  sha256: Schema.String,
  /** Storage key of the database copy. */
  object: Schema.String,
});
export type Manifest = typeof Manifest.Type;

const ManifestJson = Schema.fromJsonString(Manifest);
export const decode = Schema.decodeUnknownEffect(ManifestJson);
export const encode = Schema.encodeEffect(ManifestJson);
export const isBackupId = Schema.is(Ids.SystemBackupId);

export const databaseKey = (id: string) => `${id}.db`;
export const manifestKey = (id: string) => `${id}.json`;

/** The backup that `key` is a file of, and which of its two files it is. */
export const partOf = (key: string) => {
  const [, id = "", extension] = /^(.*)\.(db|json)$/u.exec(key) ?? [];
  return isBackupId(id) ? { id, isManifest: extension === "json" } : undefined;
};

export const wireOf = (manifest: Manifest): System.SystemBackup => {
  const { object: _, createdAt, ...shown } = manifest;
  return { ...shown, createdAt: DateTime.makeUnsafe(createdAt) };
};

export const newestFirst = Order.flip(
  Order.combine(
    Order.mapInput(Order.Number, (backup: Manifest) => backup.createdAt),
    Order.mapInput(Order.String, (backup: Manifest) => backup.id),
  ),
);

/** The backups in `dir`, newest first, and the manifests that are unreadable or lost their copy. */
export const readLocal = Effect.fn("BackupManifests.readLocal")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(dir))) return { manifests: [], broken: [] };
  const entries = yield* fs.readDirectory(dir);
  const [manifests, broken] = yield* Effect.partition(
    Arr.filter(entries, (name) => partOf(name)?.isManifest === true),
    (name) =>
      fs.readFileString(path.join(dir, name)).pipe(
        Effect.flatMap(decode),
        Effect.filterOrFail(
          ({ object }) => entries.includes(object),
          () => name,
        ),
        Effect.mapError(() => name),
      ),
    { concurrency: 4 },
  );
  return { manifests: Arr.sort(manifests, newestFirst), broken };
});
