/** Small JSON records on disk, replaced whole and synced, so that a power cut keeps one version. */
import { FileMode } from "@alloco/contract";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });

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

export const make = <A, I>(schema: Schema.Codec<A, I>) => {
  const text = Schema.fromJsonString(schema);
  const decode = Schema.decodeUnknownEffect(text);
  const encode = Schema.encodeEffect(text);
  const sync = (fs: FileSystem.FileSystem, path: string) =>
    Effect.scoped(Effect.flatMap(fs.open(path, { flag: "r" }), (file) => file.sync));
  return {
    read: Effect.fnUntraced(function* (fs: FileSystem.FileSystem, path: string) {
      const found = yield* Effect.asSome(fs.readFileString(path)).pipe(
        orWhenMissing(Option.none<string>()),
      );
      return yield* Option.match(found, {
        onNone: () => Effect.succeedNone,
        onSome: (json) => Effect.asSome(decode(json)),
      });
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
