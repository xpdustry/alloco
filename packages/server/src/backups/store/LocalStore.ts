/** Archives in a folder of the node. A put is a temporary file, `fsync`, then a rename. */
import { FileMode } from "@alloco/contract";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import {
  type Body,
  type Destination,
  digested,
  isKey,
  type ObjectInfo,
  requireKey,
  type Written,
} from "./BackupDestination.ts";
import { BackupDestinationInvalid, BackupNotFound, BackupStoreError } from "./BackupStoreErrors.ts";

const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });
const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });

const READ_CHUNK = 256 * 1024;

const isMissing = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";

/** Whoever reads an operation reads this: it names the key, never a path of the host. */
const failed = (operation: string, key: string) => (error: PlatformError.PlatformError) => {
  const { cause, _tag: tag } = error.reason;
  const code = cause instanceof Error && "code" in cause ? cause.code : tag;
  return BackupStoreError.make({ operation, key, detail: String(code) });
};

type Local = Extract<Destination, { readonly kind: "local" }>;

const placeOf = (root: string, key: string) => {
  const path = `${root}/${key}`;
  const at = path.lastIndexOf("/");
  const directory = path.slice(0, at);
  return { path, directory, temporary: `${directory}/.${path.slice(at + 1)}.tmp` };
};

export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  const put = Effect.fn("LocalStore.put")(function* <E>(
    { root }: Local,
    key: string,
    body: Body<E>,
    sha256?: string,
  ) {
    yield* requireKey(key);
    const { path, directory, temporary } = placeOf(root, key);
    const failure = failed("put", key);
    if (!(yield* Effect.mapError(fs.exists(root), failure))) {
      return yield* BackupDestinationInvalid.make({ detail: "the backup folder does not exist" });
    }
    const { stream, seen } = digested(key, body, sha256 === undefined ? undefined : { sha256 });
    yield* Effect.mapError(
      fs.makeDirectory(directory, { recursive: true, mode: PRIVATE_DIRECTORY }),
      failure,
    );
    const writing = Effect.scoped(
      Effect.gen(function* () {
        const file = yield* Effect.mapError(
          fs.open(temporary, { flag: "w", mode: PRIVATE_FILE }),
          failure,
        );
        yield* Bounded.each(stream, (chunk) => Effect.mapError(file.writeAll(chunk), failure));
        yield* Effect.mapError(file.sync, failure);
      }),
    );
    yield* writing.pipe(
      Effect.andThen(Effect.mapError(fs.rename(temporary, path), failure)),
      Effect.onError(() => Effect.ignore(fs.remove(temporary, { force: true }))),
    );
    // The rename is only durable once its directory is.
    yield* fs.open(directory).pipe(
      Effect.flatMap((opened) => opened.sync),
      Effect.scoped,
      Effect.mapError(failure),
    );
    return seen.written ?? (yield* Effect.die("the archive was not read to its end"));
  });

  /**
   * The file of `key`, if it is one. A contained worker wrote what is in scratch and has ended, so
   * a link it left is still there to see, and is never followed out of `root`.
   */
  const find = Effect.fn("LocalStore.find")(function* ({ root }: Local, key: string) {
    yield* requireKey(key);
    const { path } = placeOf(root, key);
    const found = yield* Effect.all([fs.realPath(root), fs.realPath(path), fs.stat(path)], {
      concurrency: 1,
    }).pipe(
      Effect.asSome,
      Effect.catchIf(isMissing, () => Effect.succeedNone),
      Effect.mapError(failed("stat", key)),
    );
    if (Option.isNone(found)) return Option.none<ObjectInfo>();
    const [base, real, info] = found.value;
    return real === `${base}/${key}` && info.type === "File"
      ? Option.some<ObjectInfo>({ key, bytes: Number(info.size) })
      : yield* BackupDestinationInvalid.make({ detail: `${key} is not a regular file` });
  });

  const get = (
    from: Local,
    key: string,
  ): Stream.Stream<Uint8Array, BackupNotFound | BackupStoreError | BackupDestinationInvalid> =>
    Stream.unwrap(
      Effect.map(find(from, key), (found) =>
        Option.isNone(found)
          ? Stream.fail<BackupNotFound | BackupStoreError>(BackupNotFound.make({ key }))
          : Stream.mapError(
              fs.stream(placeOf(from.root, key).path, { chunkSize: READ_CHUNK }),
              // A deletion may come between the look and the read.
              (error) =>
                isMissing(error) ? BackupNotFound.make({ key }) : failed("read", key)(error),
            ),
      ),
    );

  const remove = Effect.fn("LocalStore.remove")(function* ({ root }: Local, key: string) {
    yield* requireKey(key);
    const { path, temporary } = placeOf(root, key);
    yield* Effect.forEach([path, temporary], (each) => fs.remove(each, { force: true }), {
      concurrency: 1,
      discard: true,
    }).pipe(Effect.mapError(failed("remove", key)));
  });

  const list = Effect.fn("LocalStore.list")(function* ({ root }: Local, prefix = "") {
    const names = yield* Effect.mapError(
      fs.readDirectory(root, { recursive: true }),
      failed("list", prefix),
    );
    const keys = Arr.filter(names, (name) => isKey(name) && Str.startsWith(prefix)(name));
    const found = yield* Effect.forEach(
      Arr.sort(keys, Str.Order),
      (key) =>
        fs.stat(`${root}/${key}`).pipe(
          Effect.map((info) =>
            info.type === "File"
              ? Option.some<ObjectInfo>({ key, bytes: Number(info.size) })
              : Option.none(),
          ),
          Effect.catchIf(isMissing, () => Effect.succeedNone),
          Effect.mapError(failed("list", key)),
        ),
      { concurrency: 8 },
    );
    return Arr.getSomes(found);
  });

  const verify = (on: Local, key: string, written: Written) =>
    Bounded.drain(digested(key, get(on, key), written).stream);

  return { put, get, head: find, remove, list, verify };
});
