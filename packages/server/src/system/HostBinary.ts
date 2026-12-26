/** The `alloco` command of a node's host: the binary of the image the node runs. */
import { FileMode } from "@alloco/contract";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import type { ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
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

/** Its presence beside a binary makes that binary a node's. Nothing reads it. */
const MARKER = "alloco.node";
const MARKER_TEXT =
  "The alloco node in the parent directory manages the alloco beside this file.\n";
const READABLE = FileMode.of({
  owner: { r: true, w: true },
  group: { r: true },
  other: { r: true },
});

/** Lists the directory, so a marker of any file type counts. If that fails, assumes there is one. */
const isMarked = Effect.fn("HostBinary.isMarked")(function* (binDir: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readDirectory(binDir).pipe(
    Effect.map((names) => names.includes(MARKER)),
    Effect.orElseSucceed(() => true),
  );
});

const mark = Effect.fn("HostBinary.mark")(function* (binDir: string) {
  if (yield* isMarked(binDir)) return;
  const host = yield* Host;
  yield* host.writeFileAt(binDir, MARKER, new TextEncoder().encode(MARKER_TEXT), {
    mode: READABLE,
  });
});

/** Replaces the host's binary with the one in `image`. A running one goes on undisturbed. */
export const place = Effect.fn("HostBinary.place")(function* (binDir: string, image: ImageId) {
  const containers = yield* SelfContainers;
  // First: a crash before the copy leaves the marker beside the node's previous binary, or none.
  yield* mark(binDir);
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

/** The node that `binary` belongs to; none if it is a standalone CLI. */
export const nodeOf = Effect.fn("HostBinary.nodeOf")(function* (binary: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolve = (file: string) => fs.realPath(file).pipe(Effect.orElseSucceed(() => file));
  const real = yield* resolve(binary);
  const binDir = path.dirname(real);
  // Updaters up to v2026.12.13 do not write the marker: https://github.com/xpdustry/alloco/issues/202
  const unmarked = InstallSettings.layoutOf(InstallSettings.DEFAULT_ROOT).binary;
  return (yield* isMarked(binDir)) || real === (yield* resolve(unmarked))
    ? Option.some({ root: path.dirname(binDir), marker: path.join(binDir, MARKER) })
    : Option.none();
});

const decodeLaunch = Schema.decodeUnknownEffect(UpdateRecord.LaunchSettingsJson);

/** Settings of the node that `binary` belongs to, for commands that were not given them. */
export const settingsFor = Effect.fn("HostBinary.settingsFor")(function* (binary: string) {
  const node = yield* nodeOf(binary);
  if (Option.isNone(node)) return ConfigProvider.fromEnvRecord({});
  const { root } = node.value;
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
