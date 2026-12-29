/** The `alloco` command of a node's host: the binary of the image the node runs. */
import { FileMode } from "@alloco/contract";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import type { ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as InstallSettings from "./InstallSettings.ts";
import * as Launch from "./Launch.ts";
import { copyDurably } from "./UpdateParts.ts";

/** Where `docker/alloco.Dockerfile` puts it. */
const IN_IMAGE = "/usr/local/bin/alloco";
const NAME = "alloco";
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

/** Whether the host has an `alloco` of the node. */
export const isPlaced = (binDir: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(`${binDir}/${NAME}`));

/** Settings of the node that has `binary` at `<root>/bin/alloco`, for commands not given them. */
export const settingsFor = Effect.fn("HostBinary.settingsFor")(function* (binary: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const real = yield* fs.realPath(binary).pipe(Effect.orElseSucceed(() => binary));
  const root = path.dirname(path.dirname(real));
  const { dataDir, launchFile, binary: own } = InstallSettings.layoutOf(root);
  const isNode =
    real === own && (yield* fs.exists(dataDir).pipe(Effect.orElseSucceed(() => false)));
  if (!isNode) return ConfigProvider.fromEnvRecord({});
  const settings = yield* fs
    .readFileString(launchFile)
    .pipe(Effect.flatMap(Launch.decode), Effect.option);
  return ConfigProvider.fromEnvRecord({
    ALLOCO_ROOT: root,
    ALLOCO_DATA_DIR: dataDir,
    ...Option.match(settings, { onNone: () => ({}), onSome: InstallSettings.commandEnvOf }),
  });
});
