import { FileMode } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import type { HostFsError } from "../../host/HostErrors.ts";
import { mountInfo } from "../../host/Proc.ts";
import * as VolumeRoots from "../../host/VolumeRoots.ts";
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
  /** The directory accepted at `device`. Missing until one is, as in records of older versions. */
  root: Schema.optionalKey(VolumeRoots.DirectoryIdentity),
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

  const failed =
    (operation: string) =>
    (error: PlatformError.PlatformError | Schema.SchemaError | HostFsError) =>
      EngineError.make({ operation, detail: error.message });

  const viewOf = (stored: Stored): VolumeInspect => ({
    name: stored.name,
    labels: stored.labels,
    mountpoint: pathOf(stored),
    ...(stored.root === undefined ? {} : { root: stored.root }),
    options: stored.device === null ? {} : { device: stored.device },
  });

  const lookAt = (operation: string, path: string) =>
    Effect.mapError(VolumeRoots.look(path), failed(operation));

  const readOwned = Effect.fnUntraced(function* (operation: string, name: string) {
    if (!NAME.test(name)) return Option.none<Stored>();
    const stored = yield* Effect.mapError(file.read(fs, recordOf(name)), failed(operation));
    return Option.filter(stored, ({ labels }) => isOwned("volume", installation, labels));
  });

  /** What is at the volume's path: the volume, something else, or nothing. */
  const stateOf = Effect.fnUntraced(function* (operation: string, stored: Stored) {
    const found = yield* lookAt(operation, pathOf(stored));
    if (Option.isNone(found)) return "missing";
    if (stored.device === null) return "itself";
    return stored.root !== undefined && VolumeRoots.isSame(stored.root, found.value)
      ? "itself"
      : "other";
  });

  const refuse = (operation: string, name: string, stored: Option.Option<Stored>) =>
    EngineNotFound.make({
      operation,
      kind: "volume",
      id: name,
      ...Option.match(stored, {
        onNone: () => ({}),
        onSome: ({ device, root }) =>
          device === null ? {} : { refused: { directory: device, isReplaced: root !== undefined } },
      }),
    });

  const find = Effect.fnUntraced(function* (operation: string, name: string) {
    const stored = yield* readOwned(operation, name);
    if (Option.isNone(stored)) return yield* refuse(operation, name, stored);
    const state = yield* stateOf(operation, stored.value);
    return state === "itself" ? stored.value : yield* refuse(operation, name, stored);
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
    if (Option.isSome(known)) {
      if (!isOwned("volume", installation, known.value.labels)) {
        return yield* EngineConflict.make({
          operation,
          detail: `The volume ${name} belongs to a different installation.`,
        });
      }
      if (spec.root === undefined) return yield* inspectVolume(name);
    }
    const isTaken = device !== null && spec.root === undefined;
    const taken = isTaken ? yield* lookAt(operation, device) : Option.none();
    const root = spec.root ?? Option.getOrNull(taken);
    const stored: Stored = {
      name,
      labels: { ...spec.labels, [Label.installation]: installation, [Label.kind]: kind },
      device,
      ...(root === null ? {} : { root }),
    };
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(homeOf(name), { recursive: true, mode: PRIVATE_DIR });
      if (device === null) {
        yield* fs.makeDirectory(pathOf(stored), { recursive: true });
        yield* fs.chmod(pathOf(stored), DATA_DIR);
      }
    }).pipe(Effect.mapError(failed(operation)));
    yield* Effect.mapError(file.write(fs, recordOf(name), stored), failed(operation));
    if (device !== null) yield* VolumeRoots.expect(device, root);
    return viewOf(stored);
  });

  const listVolumes: Shape["listVolumes"] = Effect.fn("Engine.listVolumes")(function* (
    labels = {},
  ) {
    const operation = "list volumes";
    const names = yield* Effect.mapError(JsonFile.names(fs, dir), failed(operation));
    const found = yield* Effect.forEach(
      names,
      (name) =>
        find(operation, name).pipe(
          Effect.asSome,
          Effect.catchTags({ EngineNotFound: () => Effect.succeedNone }),
        ),
      { concurrency: 8 },
    );
    return Arr.map(
      Arr.filter(Arr.getSomes(found), (stored) => carries(stored.labels, labels)),
      viewOf,
    );
  });

  const removeVolume: Shape["removeVolume"] = Effect.fn("Engine.removeVolume")(function* (name) {
    const operation = "remove volume";
    const stored = yield* readOwned(operation, name);
    if (Option.isNone(stored)) return yield* refuse(operation, name, stored);
    const state = yield* stateOf(operation, stored.value);
    // The disk of a volume with something else in its place may come back.
    if (state === "other") return yield* refuse(operation, name, stored);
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

  /**
   * Whether the process has another directory at its mount than the one at `source` now. Its view
   * does not change when a disk is mounted over, or unmounted from, the path it was started on.
   */
  const isElsewhere = Effect.fnUntraced(function* (
    pid: number,
    { source, destination }: { readonly source: string; readonly destination: string },
  ) {
    // A mount point the kernel lists has no symbolic links, which would lead out of the container.
    const mounts = yield* fs.readFileString(`/proc/${pid}/mountinfo`);
    if (!mountInfo(mounts).some(({ mountPoint }) => mountPoint === destination)) return false;
    const [used, now] = yield* Effect.all(
      [VolumeRoots.look(`/proc/${pid}/root${destination}`), VolumeRoots.look(source)],
      { concurrency: 1 },
    );
    return Option.exists(
      used,
      (root) => !Option.exists(now, (there) => VolumeRoots.isSame(root, there)),
    );
  });

  /** Tells the host of every directory accepted before this start, so that it opens no other. */
  const expectAll = Effect.gen(function* () {
    const names = yield* JsonFile.names(fs, dir);
    for (const name of names) {
      const stored = yield* Effect.option(file.read(fs, recordOf(name)));
      const known = Option.getOrNull(Option.flatten(stored));
      if (known?.device == null) continue;
      yield* VolumeRoots.expect(known.device, known.root ?? null);
    }
  }).pipe(Effect.mapError(failed("read volumes")));

  return { createVolume, inspectVolume, listVolumes, removeVolume, locate, isElsewhere, expectAll };
};
