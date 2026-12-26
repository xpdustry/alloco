import { FileMode } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import {
  EngineBadRequest,
  EngineConflict,
  EngineError,
  type EngineFailure,
  EngineNotFound,
} from "../EngineErrors.ts";
import type { EngineShape, VolumeInspect } from "../EngineTypes.ts";
import { carries, isOwned, Label } from "../Labels.ts";
import * as JsonFile from "./JsonFile.ts";

const PRIVATE_DIR = FileMode.dirOf({ owner: { r: true, w: true, x: true } });
const DATA_DIR = FileMode.dirOf({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: { r: true, x: true },
});
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u;

const Stored = Schema.Struct({
  name: Schema.String,
  labels: Schema.Record(Schema.String, Schema.String),
  /** A directory its maker manages; `null` when the engine keeps the data itself. */
  device: Schema.NullOr(Schema.String),
});
type Stored = typeof Stored.Type;
const file = JsonFile.make(Stored);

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
  const recordOf = (name: string) => `${homeOf(name)}/volume.json`;
  const pathOf = ({ name, device }: Stored) => device ?? `${homeOf(name)}/data`;

  const failed = (operation: string) => (error: PlatformError.PlatformError | Schema.SchemaError) =>
    EngineError.make({ operation, detail: error.message });

  const viewOf = (stored: Stored): VolumeInspect => ({
    name: stored.name,
    labels: stored.labels,
    mountpoint: pathOf(stored),
    options: stored.device === null ? {} : { device: stored.device },
  });

  const isDirectory = (path: string) =>
    fs.stat(path).pipe(
      Effect.map(({ type }) => type === "Directory"),
      JsonFile.orWhenMissing(false),
    );

  /**
   * Also `None` when the directory is gone. That drops the record, so that a directory made in its
   * place is not taken for the volume until alloco has checked it and records it again.
   */
  const read = Effect.fnUntraced(function* (operation: string, name: string) {
    if (!NAME.test(name)) return Option.none<Stored>();
    const stored = yield* Effect.mapError(file.read(fs, recordOf(name)), failed(operation));
    if (Option.isNone(stored)) return stored;
    const isThere = yield* Effect.mapError(isDirectory(pathOf(stored.value)), failed(operation));
    if (isThere) return stored;
    if (stored.value.device !== null) {
      yield* Effect.mapError(fs.remove(recordOf(name), { force: true }), failed(operation));
    }
    return Option.none<Stored>();
  });

  const find = Effect.fnUntraced(function* (operation: string, name: string) {
    const stored = yield* read(operation, name);
    if (Option.isNone(stored) || !isOwned("volume", installation, stored.value.labels)) {
      return yield* EngineNotFound.make({ operation, kind: "volume", id: name });
    }
    return stored.value;
  });

  const inspectVolume: Shape["inspectVolume"] = (name) =>
    Effect.map(find("inspect volume", name), viewOf);

  const createVolume: Shape["createVolume"] = Effect.fn("Engine.createVolume")(function* (spec) {
    const operation = "create volume";
    const { name, kind, device = null } = spec;
    if (!NAME.test(name)) {
      return yield* EngineBadRequest.make({
        operation,
        detail: `The volume name ${name} is not valid.`,
      });
    }
    const known = yield* Effect.mapError(file.read(fs, recordOf(name)), failed(operation));
    const stored: Stored = {
      name,
      labels: { ...spec.labels, [Label.installation]: installation, [Label.kind]: kind },
      device,
    };
    if (Option.isSome(known)) {
      if (!isOwned("volume", installation, known.value.labels)) {
        return yield* EngineConflict.make({
          operation,
          detail: `The volume ${name} belongs to a different installation.`,
        });
      }
      return yield* inspectVolume(name);
    }
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(homeOf(name), { recursive: true, mode: PRIVATE_DIR });
      if (device === null) {
        yield* fs.makeDirectory(pathOf(stored), { recursive: true });
        yield* fs.chmod(pathOf(stored), DATA_DIR);
      }
    }).pipe(Effect.mapError(failed(operation)));
    yield* Effect.mapError(file.write(fs, recordOf(name), stored), failed(operation));
    return viewOf(stored);
  });

  const listVolumes: Shape["listVolumes"] = Effect.fn("Engine.listVolumes")(function* (
    labels = {},
  ) {
    const operation = "list volumes";
    const names = yield* Effect.mapError(JsonFile.names(fs, dir), failed(operation));
    const found = yield* Effect.forEach(names, (name) => read(operation, name), {
      concurrency: 8,
    });
    return Arr.map(
      Arr.filter(
        Arr.getSomes(found),
        (stored) =>
          isOwned("volume", installation, stored.labels) && carries(stored.labels, labels),
      ),
      viewOf,
    );
  });

  const removeVolume: Shape["removeVolume"] = Effect.fn("Engine.removeVolume")(function* (name) {
    const operation = "remove volume";
    yield* find(operation, name);
    const user = yield* userOf(name);
    if (Option.isSome(user)) {
      return yield* EngineConflict.make({
        operation,
        detail: `Container ${user.value} uses the volume ${name}.`,
      });
    }
    yield* Effect.mapError(fs.remove(homeOf(name), { recursive: true }), failed(operation));
  });

  /** Where the volume is on the host, for a mount. */
  const locate = (operation: string, name: string) => Effect.map(find(operation, name), pathOf);

  return { createVolume, inspectVolume, listVolumes, removeVolume, locate };
};
