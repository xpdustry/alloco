/** The `alloco` command of a node's host: the binary of the image the node runs. */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- `CliRelease.Running` is a synchronous default.
import * as NodeFS from "node:fs";

import { FileMode } from "@alloco/contract";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import type { ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as InstallSettings from "./InstallSettings.ts";
import { copyDurably, verifyCopy } from "./UpdateParts.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

/** Where `docker/alloco.Dockerfile` puts it. */
const IN_IMAGE = "/usr/local/bin/alloco";
const NAME = "alloco";
const COPY = "alloco.before-update";
const EXECUTABLE = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: { r: true, x: true },
});

/** Replaces the host's binary with the one in `image`. A running one goes on undisturbed. */
export const place = Effect.fn("HostBinary.place")(function* (binDir: string, image: ImageId) {
  const containers = yield* SelfContainers;
  yield* containers.withImageFile(image, IN_IMAGE, (source) =>
    copyDurably(source, binDir, NAME, EXECUTABLE),
  );
});

/** Copies the host's binary for `restore`, and returns the copy's SHA-256. */
export const keep = Effect.fn("HostBinary.keep")(function* (binDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const binary = `${binDir}/${NAME}`;
  if (!(yield* fs.exists(binary))) return Option.none<string>();
  return yield* Effect.asSome(copyDurably(binary, binDir, COPY));
});

export const restore = Effect.fn("HostBinary.restore")(function* (binDir: string, sha256: string) {
  const copy = `${binDir}/${COPY}`;
  yield* verifyCopy(copy, sha256);
  yield* copyDurably(copy, binDir, NAME, EXECUTABLE);
});

export const drop = (binDir: string) =>
  Effect.flatMap(Host, (host) => host.removePath(binDir, COPY));

/** The root of the node that `binary` belongs to. */
export const nodeRootOf = (binary: string): string | undefined => {
  const root = /^(.+)\/bin\/alloco$/u.exec(binary)?.[1];
  if (root === undefined) return undefined;
  // Not the data directory: its disk may not be mounted.
  return NodeFS.existsSync(InstallSettings.layoutOf(root).engineDir) ? root : undefined;
};

const decodeLaunch = Schema.decodeUnknownEffect(UpdateRecord.LaunchSettingsJson);

/** Settings of the node that `binary` belongs to, for commands that were not given them. */
export const settingsFor = Effect.fn("HostBinary.settingsFor")(function* (binary: string) {
  const root = nodeRootOf(binary);
  if (root === undefined) return ConfigProvider.fromEnvRecord({});
  const fs = yield* FileSystem.FileSystem;
  const { dataDir, launchFile } = InstallSettings.layoutOf(root);
  const settings = yield* fs
    .readFileString(launchFile)
    .pipe(Effect.flatMap(decodeLaunch), Effect.option);
  return ConfigProvider.fromEnvRecord({
    ALLOCO_ROOT: root,
    ALLOCO_DATA_DIR: dataDir,
    ...Option.match(settings, { onNone: () => ({}), onSome: InstallSettings.commandEnvOf }),
  });
});
