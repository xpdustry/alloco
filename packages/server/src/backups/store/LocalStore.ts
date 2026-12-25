/** Local directory backup store. Writes atomically via `O_EXCL` temp file -> `fsync` -> `rename` -> directory `fsync`, opening every path component with `O_NOFOLLOW`. */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- O_EXCL/O_NOFOLLOW opens and directory fsync, which FileSystem does not expose.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the same descriptor-level calls, as promises.
import * as NodeFSP from "node:fs/promises";

import { FileMode } from "@alloco/contract";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import {
  type Body,
  digester,
  type ObjectInfo,
  segmentsOf,
  streamOf,
  type Written,
} from "./BackupDestination.ts";
import {
  BackupCorrupt,
  BackupDestinationInvalid,
  BackupNotFound,
  BackupStoreError,
} from "./BackupStoreErrors.ts";

const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });
const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });

const READ_CHUNK = 256 * 1024;
const { O_CREAT, O_DIRECTORY, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY } =
  NodeFS.constants;

// Strip Node's `/proc/self/fd/...` paths from OS error messages; callers identify objects by `key`.
const describe = (cause: unknown) =>
  cause instanceof Error
    ? "path" in cause
      ? cause.message.replaceAll(/(?: ->)? '[^']*'/gu, "")
      : cause.message
    : String(cause);

const codeOf = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

const call = <A>(operation: string, key: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => BackupStoreError.make({ operation, key, detail: describe(cause) }),
  });

class Missing extends Schema.TaggedError<Missing>()("Missing", {}) {}

const optional = <A>(operation: string, key: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      codeOf(cause) === "ENOENT"
        ? Missing.make({})
        : BackupStoreError.make({ operation, key, detail: describe(cause) }),
  }).pipe(Effect.asSome, Effect.catchTags({ Missing: () => Effect.succeedNone }));

const refused = (path: string, why: string) =>
  BackupDestinationInvalid.make({ detail: `${path}: ${why}` });

type Handle = NodeFSP.FileHandle;

const anchorOf = (handle: Handle) => `/proc/self/fd/${handle.fd}`;

const closeLater = (key: string) => (handle: Handle) =>
  Effect.ignore(call("close", key, () => handle.close()));

const openDirectory = (key: string, path: string, shown = path) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () => NodeFSP.open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW),
      catch: (cause) => {
        const code = codeOf(cause);
        if (code === "ENOENT") return Missing.make({});
        return code === "ELOOP" || code === "ENOTDIR"
          ? refused(shown, "not a real directory below the backup root")
          : BackupStoreError.make({ operation: "open directory", key, detail: describe(cause) });
      },
    }).pipe(Effect.asSome, Effect.catchTags({ Missing: () => Effect.succeedNone })),
    (opened) => (Option.isSome(opened) ? closeLater(key)(opened.value) : Effect.void),
  );

// Walk and pin each parent directory via `/proc/self/fd` + `O_NOFOLLOW` to prevent symlink-swap TOCTOU races.
const parentOf = Effect.fn("LocalStore.parentOf")(function* (
  root: string,
  key: string,
  segments: ReadonlyArray<string>,
  create: boolean,
) {
  if (!Str.startsWith("/")(root)) return yield* refused(root, "the backup root is not absolute");
  const opened = yield* openDirectory(key, root);
  if (Option.isNone(opened)) return yield* refused(root, "the backup root does not exist");
  let current = opened.value;
  let shown = root;
  for (const segment of Arr.dropRight(segments, 1)) {
    const child = `${anchorOf(current)}/${segment}`;
    shown = `${shown}/${segment}`;
    let next = yield* openDirectory(key, child, shown);
    if (Option.isNone(next)) {
      if (!create) return Option.none<Handle>();
      yield* Effect.tryPromise({
        try: () => NodeFSP.mkdir(child, { mode: PRIVATE_DIRECTORY }),
        catch: (cause) =>
          codeOf(cause) === "EEXIST"
            ? Missing.make({})
            : BackupStoreError.make({ operation: "mkdir", key, detail: describe(cause) }),
      }).pipe(Effect.catchTags({ Missing: () => Effect.void }));
      next = yield* openDirectory(key, child, shown);
    }
    if (Option.isNone(next)) return yield* refused(shown, "vanished while it was created");
    current = next.value;
  }
  return Option.some(current);
});

const leafOf = (segments: ReadonlyArray<string>) => segments.at(-1) ?? "";

// Runs once per chunk of an archive, thousands of times a GiB: no span of its own.
const writeAll = Effect.fnUntraced(function* (handle: Handle, key: string, chunk: Uint8Array) {
  let offset = 0;
  while (offset < chunk.length) {
    const from = offset;
    const { bytesWritten } = yield* call("write", key, () =>
      handle.write(chunk, from, chunk.length - from, null),
    );
    offset += bytesWritten;
  }
});

export const put = <E>(
  root: string,
  key: string,
  body: Body<E>,
  expectedSha256?: string,
): Effect.Effect<Written, E | BackupStoreError | BackupCorrupt | BackupDestinationInvalid> =>
  Effect.scoped(
    Effect.gen(function* () {
      const segments = yield* segmentsOf(key);
      const parent = yield* parentOf(root, key, segments, true);
      if (Option.isNone(parent)) return yield* refused(root, "the backup root vanished");
      const directory = parent.value;
      const leaf = leafOf(segments);
      const suffix = yield* Random.nextIntBetween(0, 2 ** 31);
      const temporary = `${anchorOf(directory)}/.${leaf}.${suffix.toString(36)}.tmp`;
      const target = `${anchorOf(directory)}/${leaf}`;
      const digest = digester();
      const written = yield* Effect.acquireUseRelease(
        call("create", key, () =>
          NodeFSP.open(temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, PRIVATE_FILE),
        ),
        (handle) =>
          Bounded.each(streamOf(body), (chunk) => {
            digest.update(chunk);
            return writeAll(handle, key, chunk);
          }).pipe(
            Effect.andThen(call("fsync", key, () => handle.sync())),
            Effect.map(digest.finish),
          ),
        closeLater(key),
      ).pipe(
        Effect.filterOrFail(
          (done) => expectedSha256 === undefined || done.sha256 === expectedSha256,
          (done) =>
            BackupCorrupt.make({ key, expected: expectedSha256 ?? "", actual: done.sha256 }),
        ),
        Effect.tap(() => call("rename", key, () => NodeFSP.rename(temporary, target))),
        Effect.onError(() =>
          Effect.ignore(optional("unlink", key, () => NodeFSP.unlink(temporary))),
        ),
      );
      yield* call("fsync directory", key, () => directory.sync());
      return written;
    }).pipe(Effect.withSpan("LocalStore.put")),
  );

const placeOf = Effect.fn("LocalStore.placeOf")(function* (root: string, key: string) {
  const segments = yield* segmentsOf(key);
  const directory = yield* parentOf(root, key, segments, false);
  return Option.map(directory, (found) => `${anchorOf(found)}/${leafOf(segments)}`);
});

const readFrom = (handle: Handle, key: string) =>
  Stream.paginate(0, (position: number) =>
    Effect.map(
      call("read", key, () => handle.read(new Uint8Array(READ_CHUNK), 0, READ_CHUNK, position)),
      ({ buffer, bytesRead }) =>
        bytesRead === 0
          ? ([[], Option.none<number>()] as const)
          : ([[buffer.subarray(0, bytesRead)], Option.some(position + bytesRead)] as const),
    ),
  );

/** Opens a regular file, with `O_NONBLOCK` so a planted FIFO cannot block `open` before `stat` rejects it. */
const openFile = Effect.fn("LocalStore.openFile")(function* (root: string, key: string) {
  const place = yield* placeOf(root, key);
  if (Option.isNone(place)) return yield* BackupNotFound.make({ key });
  const path = place.value;
  const handle = yield* Effect.acquireRelease(
    optional("open", key, () => NodeFSP.open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)),
    (opened) => (Option.isSome(opened) ? closeLater(key)(opened.value) : Effect.void),
  );
  if (Option.isNone(handle)) return yield* BackupNotFound.make({ key });
  const opened = handle.value;
  const stats = yield* call("stat", key, () => opened.stat());
  if (!stats.isFile()) return yield* refused(key, "not a regular file");
  return opened;
});

export const verify = Effect.fn("LocalStore.verify")(function* (
  root: string,
  key: string,
  written: Written,
) {
  const handle = yield* openFile(root, key);
  const digest = digester();
  yield* Bounded.each(readFrom(handle, key), (chunk) => Effect.sync(() => digest.update(chunk)));
  const read = digest.finish();
  if (read.bytes !== written.bytes || read.sha256 !== written.sha256) {
    return yield* BackupCorrupt.make({
      key,
      expected: `${written.bytes} bytes, sha256 ${written.sha256}`,
      actual: `${read.bytes} bytes, sha256 ${read.sha256}`,
    });
  }
}, Effect.scoped);

export const get = (root: string, key: string) =>
  Stream.unwrap(Effect.map(openFile(root, key), (handle) => readFrom(handle, key)));

/** How often `follow` looks for what its writer added. */
const FOLLOW_EVERY = Duration.millis(250);

/**
 * Streams a file while its writer still appends to it. It may not exist yet. The stream ends at
 * the file's end once `finished` succeeds, so a reader never takes half a file for a whole one.
 * Until then it gives whole runs of `step` bytes, never starting one it would have to wait in.
 */
export const follow = (root: string, key: string, step: number, finished: Effect.Effect<void>) =>
  Stream.unwrap(
    Effect.gen(function* () {
      let ended = false;
      const wait = Effect.as(finished, true).pipe(
        Effect.timeoutOrElse({ duration: FOLLOW_EVERY, orElse: () => Effect.succeed(false) }),
      );
      let found = yield* head(root, key);
      while (!ended && Option.isNone(found)) {
        ended = yield* wait;
        found = yield* head(root, key);
      }
      const handle = yield* openFile(root, key);
      return Stream.paginate(
        { position: 0, until: 0 },
        Effect.fnUntraced(function* ({ position, until }) {
          let end = until;
          while (position === end) {
            const { size } = yield* call("stat", key, () => handle.stat());
            if (ended && size === position) return [[], Option.none()] as const;
            if (ended || size - position >= step) end = Math.min(size, position + step);
            else ended = yield* wait;
          }
          const length = Math.min(READ_CHUNK, end - position);
          const { buffer, bytesRead } = yield* call("read", key, () =>
            handle.read(new Uint8Array(Math.max(length, 0)), 0, length, position),
          );
          if (bytesRead <= 0) {
            return yield* BackupStoreError.make({
              operation: "read",
              key,
              detail: "the file was cut short while it was read",
            });
          }
          const next = { position: position + bytesRead, until: end };
          return [[buffer.subarray(0, bytesRead)], Option.some(next)] as const;
        }),
      );
    }),
  );

export const head = (root: string, key: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const place = yield* placeOf(root, key);
      if (Option.isNone(place)) return Option.none<ObjectInfo>();
      const path = place.value;
      const info = yield* optional("stat", key, () => NodeFSP.lstat(path));
      return Option.flatMap(info, (stats) =>
        stats.isFile() ? Option.some<ObjectInfo>({ key, bytes: stats.size }) : Option.none(),
      );
    }).pipe(Effect.withSpan("LocalStore.head")),
  );

export const remove = (root: string, key: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const place = yield* placeOf(root, key);
      if (Option.isNone(place)) return;
      const path = place.value;
      yield* optional("unlink", key, () => NodeFSP.unlink(path));
    }).pipe(Effect.withSpan("LocalStore.remove")),
  );

type Visit = (
  anchor: string,
  keyPrefix: string,
  entry: NodeFS.Dirent,
) => Effect.Effect<void, BackupStoreError>;

const walkFiles = (root: string, visit: Visit) =>
  Effect.scoped(
    Effect.gen(function* () {
      const walk: (
        directory: Handle,
        keyPrefix: string,
      ) => Effect.Effect<void, BackupStoreError | BackupDestinationInvalid> = Effect.fn(
        "LocalStore.walk",
      )(function* (directory: Handle, keyPrefix: string) {
        const anchor = anchorOf(directory);
        const entries = yield* call("list", keyPrefix, () =>
          NodeFSP.readdir(anchor, { withFileTypes: true }),
        );
        for (const entry of Arr.sortWith(entries, (dirent) => dirent.name, Str.Order)) {
          const key = `${keyPrefix}${entry.name}`;
          if (entry.isDirectory() && !Str.startsWith(".")(entry.name)) {
            yield* Effect.scoped(
              Effect.flatMap(openDirectory(key, `${anchor}/${entry.name}`), (child) =>
                Option.isSome(child) ? walk(child.value, `${key}/`) : Effect.void,
              ),
            );
          } else if (entry.isFile()) {
            yield* visit(anchor, keyPrefix, entry);
          }
        }
      });
      const opened = yield* parentOf(root, "", [""], false);
      if (Option.isSome(opened)) yield* walk(opened.value, "");
    }),
  );

export const list = Effect.fn("LocalStore.list")(function* (root: string, prefix = "") {
  const found: Array<ObjectInfo> = [];
  yield* walkFiles(root, (anchor, keyPrefix, entry) => {
    const key = `${keyPrefix}${entry.name}`;
    if (Str.startsWith(".")(entry.name) || !Str.startsWith(prefix)(key)) return Effect.void;
    return Effect.map(
      optional("stat", key, () => NodeFSP.lstat(`${anchor}/${entry.name}`)),
      (stats) => {
        if (Option.isSome(stats) && stats.value.isFile())
          found.push({ key, bytes: stats.value.size });
      },
    );
  });
  const listed: ReadonlyArray<ObjectInfo> = found;
  return listed;
});

const TEMPORARY = /^\.(.+)\.[0-9a-z]+\.tmp$/u;

export const sweep = Effect.fn("LocalStore.sweep")(function* (
  root: string,
  busy: (key: string) => boolean,
) {
  const swept: Array<string> = [];
  yield* walkFiles(root, (anchor, keyPrefix, entry) => {
    const leaf = TEMPORARY.exec(entry.name)?.[1];
    if (leaf === undefined) return Effect.void;
    const key = `${keyPrefix}${leaf}`;
    if (busy(key)) return Effect.void;
    return Effect.map(
      optional("unlink", key, () => NodeFSP.unlink(`${anchor}/${entry.name}`)),
      () => {
        swept.push(key);
      },
    );
  });
  const done: ReadonlyArray<string> = swept;
  return done;
});
