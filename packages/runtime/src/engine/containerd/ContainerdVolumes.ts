import { FileMode } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  EngineBadRequest,
  EngineConflict,
  type EngineFailure,
  EngineNotFound,
  failedAs,
} from "../EngineErrors.ts";
import type { EngineShape, VolumeInspect } from "../EngineTypes.ts";
import { isOwned, Label } from "../Labels.ts";
import * as JsonFile from "./JsonFile.ts";

const DATA_DIR = FileMode.dirOf({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: { r: true, x: true },
});

const Stored = Schema.Struct({
  name: Schema.String,
  labels: Schema.Record(Schema.String, Schema.String),
  /** A directory its maker manages; `null` when the engine keeps the data itself. */
  device: Schema.NullOr(Schema.String),
});
type Stored = typeof Stored.Type;

type Shape = Pick<EngineShape, "createVolume" | "inspectVolume" | "listVolumes" | "removeVolume">;

/** Volumes as host directories, each with a record: a directory without one is not a volume. */
export const make = (dependencies: {
  readonly fs: FileSystem.FileSystem;
  readonly dir: string;
  readonly installation: string;
  /** The container that mounts the volume, running or not. */
  readonly userOf: (name: string) => Effect.Effect<Option.Option<string>, EngineFailure>;
}) => {
  const { fs, dir, installation, userOf } = dependencies;
  const homeOf = (name: string) => `${dir}/${name}`;
  const pathOf = ({ name, device }: Stored) => device ?? `${homeOf(name)}/data`;
  const store = JsonFile.store({
    fs,
    schema: Stored,
    kind: "volume",
    installation,
    dir,
    fileOf: (name) => `${name}/volume.json`,
    nameOf: (entry) => entry,
  });

  const viewOf = (stored: Stored): VolumeInspect => ({
    name: stored.name,
    labels: stored.labels,
    mountpoint: pathOf(stored),
    options: stored.device === null ? {} : { device: stored.device },
  });

  /**
   * Whether its directory is there. A missing one drops the record, so that a directory made in its
   * place is not taken for the volume until alloco has checked it and records it again.
   */
  const isThere = Effect.fnUntraced(function* (stored: Stored) {
    const isDirectory = yield* fs.stat(pathOf(stored)).pipe(
      Effect.map(({ type }) => type === "Directory"),
      JsonFile.orWhenMissing(false),
    );
    if (!isDirectory && stored.device !== null) {
      yield* fs.remove(store.pathOf(stored.name), { force: true });
    }
    return isDirectory;
  });

  const find = Effect.fnUntraced(function* (operation: string, name: string) {
    const stored = yield* store.find(operation, name);
    if (yield* Effect.mapError(isThere(stored), failedAs(operation))) return stored;
    return yield* EngineNotFound.make({ operation, kind: "volume", id: name });
  });

  const inspectVolume: Shape["inspectVolume"] = (name) =>
    Effect.map(find("inspect volume", name), viewOf);

  const createVolume: Shape["createVolume"] = Effect.fn("Engine.createVolume")(function* (spec) {
    const operation = "create volume";
    const { name, kind, device = null } = spec;
    if (!JsonFile.isName(name)) {
      const detail = `The volume name ${name} is not valid.`;
      return yield* EngineBadRequest.make({ operation, detail });
    }
    const known = yield* store.read(operation, name);
    if (Option.isSome(known)) {
      if (isOwned("volume", installation, known.value.labels)) return yield* inspectVolume(name);
      const detail = `The volume ${name} belongs to a different installation.`;
      return yield* EngineConflict.make({ operation, detail });
    }
    const stored: Stored = {
      name,
      labels: { ...spec.labels, [Label.installation]: installation, [Label.kind]: kind },
      device,
    };
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(homeOf(name), { recursive: true, mode: JsonFile.PRIVATE_DIR });
      if (device === null) {
        yield* fs.makeDirectory(pathOf(stored), { recursive: true });
        yield* fs.chmod(pathOf(stored), DATA_DIR);
      }
      yield* store.write(stored);
    }).pipe(Effect.mapError(failedAs(operation)));
    return viewOf(stored);
  });

  const listVolumes: Shape["listVolumes"] = Effect.fn("Engine.listVolumes")(function* (
    labels = {},
  ) {
    const operation = "list volumes";
    const found = yield* store.list(operation, labels);
    const there = yield* Effect.filter(found, isThere, { concurrency: 8 }).pipe(
      Effect.mapError(failedAs(operation)),
    );
    return Arr.map(there, viewOf);
  });

  const removeVolume: Shape["removeVolume"] = Effect.fn("Engine.removeVolume")(function* (name) {
    const operation = "remove volume";
    yield* find(operation, name);
    const user = yield* userOf(name);
    if (Option.isSome(user)) {
      const detail = `Container ${user.value} uses the volume ${name}.`;
      return yield* EngineConflict.make({ operation, detail });
    }
    yield* Effect.mapError(fs.remove(homeOf(name), { recursive: true }), failedAs(operation));
  });

  /** Where the volume is on the host, for a mount. */
  const locate = (operation: string, name: string) => Effect.map(find(operation, name), pathOf);

  return { createVolume, inspectVolume, listVolumes, removeVolume, locate };
};
