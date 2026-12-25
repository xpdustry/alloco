/** Downloads an off-site `alloco.db` copy for `alloco recover restore-db`, when the node's disk is gone. */
import { FileMode, type System as Wire } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Redacted from "effect/Redacted";
import * as Str from "effect/String";

import type { Destination } from "#backups/store/BackupDestination.ts";
import { BackupStore } from "#backups/store/BackupStore.ts";

import { encode as encodeManifest } from "./BackupManifests.ts";
import * as OffsiteCopies from "./OffsiteCopies.ts";
import * as OffsiteTarget from "./OffsiteTarget.ts";
import { refuse } from "./Recovery.ts";

const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });

export interface Source {
  readonly bucket: Wire.SystemBackupS3;
  readonly secretAccessKey: Redacted.Redacted<string>;
  readonly installation: Option.Option<string>;
}

const isInstallation = (name: string) => /^ins_[0-9a-z]+$/u.test(name);

const installationIn = Effect.fnUntraced(function* (source: Source) {
  const { bucket, secretAccessKey } = source;
  if (Option.isSome(source.installation)) {
    return isInstallation(source.installation.value)
      ? source.installation.value
      : yield* refuse(`${source.installation.value} is not an installation ID (ins_...)`);
  }
  const store = yield* BackupStore;
  const objects = yield* store.list(
    OffsiteTarget.destinationOf(bucket, bucket.prefix, secretAccessKey),
  );
  const found = Arr.dedupe(
    Arr.flatMap(objects, ({ key }) => {
      const [folder, name = "", ...deeper] = Str.split(key, "/");
      return isInstallation(folder) && OffsiteCopies.isCopyKey(name) && deeper.length === 0
        ? [folder]
        : [];
    }),
  );
  const [only, ...others] = found;
  const where = bucket.prefix === "" ? bucket.bucket : `${bucket.bucket}/${bucket.prefix}`;
  if (only === undefined) return yield* refuse(`no alloco.db copies in ${where}`);
  if (others.length > 0) {
    return yield* refuse(
      `${where} has copies of several installations. Pass one of them with --installation: ${Arr.join(found, ", ")}`,
    );
  }
  return only;
});

export const available = Effect.fn("FetchBackup.available")(function* (source: Source) {
  const installationId = yield* installationIn(source);
  const destination = OffsiteTarget.destinationOf(
    source.bucket,
    OffsiteTarget.folderOf(source.bucket.prefix, installationId),
    source.secretAccessKey,
  );
  const { copies } = yield* OffsiteCopies.read(destination);
  return { installationId, destination, copies };
});

/** The manifest is written last, so `restore-db` never finds a copy that was not checked whole. */
export const fetch = Effect.fn("FetchBackup.fetch")(function* (options: {
  readonly source: Source;
  readonly backup: Option.Option<string>;
  readonly backupsDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* BackupStore;
  const { installationId, destination, copies } = yield* available(options.source);
  const chosen = Option.match(options.backup, {
    onNone: () => Arr.head(copies),
    onSome: (wanted) => Arr.findFirst(copies, ({ id }) => id === wanted),
  });
  if (Option.isNone(chosen)) {
    return yield* refuse(
      Option.match(options.backup, {
        onNone: () => `the bucket has no complete copy for ${installationId}`,
        onSome: (wanted) =>
          `the bucket has no complete copy ${wanted} for ${installationId}. List them with --list`,
      }),
    );
  }
  const manifest = chosen.value;
  const root = path.resolve(options.backupsDir);
  yield* fs.makeDirectory(root, { recursive: true, mode: PRIVATE_DIRECTORY });
  const local: Destination = { kind: "local", root };
  yield* store
    .put(local, manifest.object, store.get(destination, manifest.object), manifest.sha256)
    .pipe(
      Effect.catchTags({
        BackupCorrupt: ({ actual }) =>
          refuse(
            `${manifest.id} was not kept: its download has SHA-256 ${actual}, not the ${manifest.sha256} its manifest records. Pick another copy with --backup`,
          ),
      }),
    );
  const text = yield* encodeManifest(manifest);
  yield* store.put(local, OffsiteCopies.manifestKey(manifest.id), new TextEncoder().encode(text));
  return { ...manifest, installationId, file: path.join(root, manifest.object) };
});
