/** Small JSON records on disk, replaced whole and synced, so that a power cut keeps one version. */
import { FileMode } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { EngineNotFound, failedAs } from "../EngineErrors.ts";
import { carries, isOwned, type Labels } from "../Labels.ts";

export const PRIVATE_DIR = FileMode.dirOf({ owner: { r: true, w: true, x: true } });
export const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u;

export const isName = (name: string) => NAME.test(name);

export const orWhenMissing =
  <B>(value: B) =>
  <A, R>(effect: Effect.Effect<A, PlatformError.PlatformError, R>) =>
    Effect.catchIf(
      effect,
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(value),
    );

export const names = (fs: FileSystem.FileSystem, dir: string) =>
  fs.readDirectory(dir).pipe(orWhenMissing<ReadonlyArray<string>>([]));

const sync = (fs: FileSystem.FileSystem, path: string) =>
  Effect.scoped(Effect.flatMap(fs.open(path, { flag: "r" }), (file) => file.sync));

export const make = <A, I>(schema: Schema.Codec<A, I>) => {
  const text = Schema.fromJsonString(schema);
  const decode = Schema.decodeUnknownEffect(text);
  const encode = Schema.encodeEffect(text);
  return {
    read: Effect.fnUntraced(function* (fs: FileSystem.FileSystem, path: string) {
      const json = yield* fs.readFileString(path).pipe(orWhenMissing(null));
      return json === null ? Option.none<A>() : yield* Effect.asSome(decode(json));
    }),
    write: Effect.fnUntraced(function* (fs: FileSystem.FileSystem, path: string, value: A) {
      const next = `${path}.next`;
      const json = yield* encode(value);
      yield* fs.writeFileString(next, json, { mode: PRIVATE_FILE });
      yield* sync(fs, next);
      yield* fs.rename(next, path);
      yield* sync(fs, path.slice(0, path.lastIndexOf("/")));
    }),
  };
};

/** The networks or volumes of this installation, each by its name in a file of its own. */
export const store = <A extends { readonly name: string; readonly labels: Labels }, I>(options: {
  readonly fs: FileSystem.FileSystem;
  readonly schema: Schema.Codec<A, I>;
  readonly kind: "network" | "volume";
  readonly installation: string;
  readonly dir: string;
  /** The file of a name, below `dir`. */
  readonly fileOf: (name: string) => string;
  /** The name an entry of `dir` stands for. */
  readonly nameOf: (entry: string) => string;
}) => {
  const { fs, kind, installation, dir } = options;
  const file = make(options.schema);
  const pathOf = (name: string) => `${dir}/${options.fileOf(name)}`;

  /** Another installation's too. */
  const read = (operation: string, name: string) =>
    isName(name)
      ? Effect.mapError(file.read(fs, pathOf(name)), failedAs(operation))
      : Effect.succeedNone;

  return {
    pathOf,
    read,
    write: (value: A) => file.write(fs, pathOf(value.name), value),
    find: Effect.fnUntraced(function* (operation: string, name: string) {
      const found = yield* read(operation, name);
      if (Option.isSome(found) && isOwned(kind, installation, found.value.labels)) {
        return found.value;
      }
      return yield* EngineNotFound.make({ operation, kind, id: name });
    }),
    list: Effect.fnUntraced(function* (operation: string, labels: Labels) {
      const entries = yield* Effect.mapError(names(fs, dir), failedAs(operation));
      const found = yield* Effect.forEach(
        entries,
        (entry) => read(operation, options.nameOf(entry)),
        { concurrency: 8 },
      );
      return Arr.filter(
        Arr.getSomes(found),
        (each) => isOwned(kind, installation, each.labels) && carries(each.labels, labels),
      );
    }),
  };
};
