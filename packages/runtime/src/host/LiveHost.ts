import * as NodeFS from "node:fs";

import { FileMode } from "@alloco/contract";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Arr from "effect/Array";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import * as Walks from "./DirectoryWalks.ts";
import * as DiskUsageCache from "./DiskUsageCache.ts";
import * as Fifo from "./Fifo.ts";
import {
  describe,
  FileExists,
  FileUnreadable,
  fsError,
  HostFsError,
  LockHeld,
  SymlinkRefused,
} from "./HostErrors.ts";
import type {
  DirEntry,
  DirListing,
  FileRead,
  FileWrite,
  HostShape,
  Owner,
  PathInfo,
} from "./HostResults.ts";
import * as Native from "./Native.ts";
import * as NodeInspection from "./NodeInspection.ts";
import { hostGid, hostUid } from "./Ownership.ts";
import * as PathGuard from "./PathGuard.ts";
import * as ProjectQuota from "./ProjectQuota.ts";

export interface Options {
  /** Root prefix for `/proc`, `/sys`, and `/dev` (overridden by fixture tests). */
  readonly root?: string;
  /** How long a soft-quota disk usage walk is reused when its caller names no age (60 s). */
  readonly diskUsageMaxAgeMs?: number;
}

const EWOULDBLOCK = 11;
const READ_CHUNK_BYTES = 64 * 1024;
const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });
const ENTRY_TYPES: Partial<Record<FileSystem.File.Type, DirEntry["type"]>> = {
  File: "file",
  Directory: "directory",
  SymbolicLink: "symlink",
};

export const errnoCodeOf = (cause: unknown): string | undefined => {
  if (!(cause instanceof Error)) return undefined;
  const code = "code" in cause && typeof cause.code === "string" ? cause.code : undefined;
  if (code !== undefined && code !== "UNKNOWN") return code;
  if ("errno" in cause && typeof cause.errno === "number" && cause.errno !== 0) {
    return Native.errnoName(Math.abs(cause.errno));
  }
  return code;
};

export const entryOf = (
  name: string,
  info: FileSystem.File.Info,
  target: string,
  stamp = "",
): Effect.Effect<DirEntry, HostFsError> =>
  Effect.try({
    try: (): DirEntry => ({
      name,
      type: ENTRY_TYPES[info.type] ?? "other",
      size: Number(ByteSize.toBigInt(info.size)),
      modifiedAt: Option.match(info.mtime, {
        onNone: () => 0,
        onSome: (mtime) => Math.floor(mtime.getTime() / 1000),
      }),
      mode: FileMode.fromStat(info.mode),
      stamp,
    }),
    catch: fsError("list", target),
  });

type Land<L> = (
  libc: Native.Libc,
  rootFd: Native.DirFd,
  dirFd: Native.DirFd,
  temporary: string,
  name: string,
  target: string,
) => Effect.Effect<void, L>;

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const utf8Name = (raw: Buffer): ReadonlyArray<string> => {
  try {
    return [strictUtf8.decode(raw)];
  } catch {
    return [];
  }
};

export const make = Effect.fn("Host.make")(function* (options: Options = {}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const native = yield* Effect.cached(Native.load);
  const nativePipes = yield* Effect.cached(Native.loadContainers);
  const inspection = NodeInspection.make(fs, path, options.root ?? "/");
  const quota = ProjectQuota.make(native);

  const lstatOptional = (target: string) =>
    fs.lstat(target).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeedNone,
      ),
    );

  // Effect's `File.Info` does not have the change time, and its modification time stops at milliseconds.
  const stampOf = (target: string) =>
    Effect.tryPromise({
      try: () =>
        NodeFS.promises.lstat(target, { bigint: true }).then(
          (found) => Option.some(`${found.dev}:${found.ino}:${found.ctimeNs}:${found.size}`),
          (cause: unknown) => {
            if (errnoCodeOf(cause) === "ENOENT") return Option.none<string>();
            throw cause;
          },
        ),
      catch: fsError("stat", target),
    });

  const acquireStoreLock: HostShape["acquireStoreLock"] = Effect.fn("Host.acquireStoreLock")(
    function* (target) {
      const libc = yield* native.pipe(Effect.mapError(fsError("lock", target)));
      // Close immediately on contention so failed retries inside a long-lived scope never leak fds.
      yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => NodeFS.promises.open(target, "a", PRIVATE_FILE),
          catch: fsError("open", target),
        }).pipe(
          Effect.flatMap((handle) => {
            const locked = libc.flock(handle.fd, Native.LOCK_EX | Native.LOCK_NB);
            if (locked.ok) return Effect.succeed(handle);
            const failure =
              locked.errno === EWOULDBLOCK
                ? LockHeld.make({ path: target })
                : HostFsError.make({
                    operation: "lock",
                    path: target,
                    detail: Native.errnoName(locked.errno),
                  });
            return Effect.tryPromise({
              try: () => handle.close(),
              catch: fsError("close", target),
            }).pipe(Effect.ignore, Effect.andThen(Effect.fail(failure)));
          }),
        ),
        (handle) =>
          Effect.ignore(
            Effect.tryPromise({ try: () => handle.close(), catch: fsError("close", target) }),
          ),
      );
    },
  );

  const classifyOpenFailure = (
    operation: string,
    target: string,
    errno: number,
  ): Effect.Effect<PathGuard.OpenResult<Native.DirFd>, HostFsError> => {
    if (errno === Native.ENOENT) return Effect.succeed({ _tag: "missing" });
    if (errno === Native.ELOOP) return Effect.succeed({ _tag: "symlink" });
    if (errno === Native.ENOTDIR) {
      // Linux returns ENOTDIR (not ELOOP) when O_DIRECTORY|O_NOFOLLOW hits a symlink.
      return lstatOptional(target).pipe(
        Effect.mapBoth({
          onSuccess: (found): PathGuard.OpenResult<Native.DirFd> =>
            Option.match(found, {
              onNone: () => ({ _tag: "missing" }),
              onSome: (info) =>
                info.type === "SymbolicLink" ? { _tag: "symlink" } : { _tag: "other" },
            }),
          onFailure: fsError(operation, target),
        }),
      );
    }
    return Effect.fail(
      HostFsError.make({ operation, path: target, detail: Native.errnoName(errno) }),
    );
  };

  const openDir = (
    libc: Native.Libc,
    operation: string,
    dirfd: Native.DirFd,
    name: string,
    statPath: string,
  ): Effect.Effect<PathGuard.OpenResult<Native.DirFd>, HostFsError> => {
    const opened = libc.openDirAt(dirfd, name);
    return opened.ok
      ? Effect.succeed({ _tag: "directory", dir: opened.value })
      : classifyOpenFailure(operation, statPath, opened.errno);
  };

  const diskUsage = yield* DiskUsageCache.make(Walks.measure, options?.diskUsageMaxAgeMs);

  const errnoOf = (operation: string, target: string) => (cause: unknown) =>
    HostFsError.make({
      operation,
      path: target,
      detail: errnoCodeOf(cause) ?? describe(cause),
    });

  const failedCall = (operation: string, target: string, errno: number) =>
    HostFsError.make({ operation, path: target, detail: Native.errnoName(errno) });

  const onFd = <A>(
    operation: string,
    target: string,
    call: (done: (error: NodeJS.ErrnoException | null, value: A) => void) => void,
  ) =>
    // Uninterruptible until the callback: an interrupted caller's finalizer would otherwise close
    // the descriptor under a call still running, which then fails, or acts on a reused number.
    Effect.uninterruptible(
      Effect.callback<A, HostFsError>((resume) => {
        call((error, value) => {
          resume(
            error === null ? Effect.succeed(value) : Effect.fail(errnoOf(operation, target)(error)),
          );
        });
      }),
    );

  const syncFd = (operation: string, target: string, fd: number) =>
    onFd<void>(operation, target, (done) => {
      NodeFS.fsync(fd, (error) => done(error, undefined));
    });

  // Chown before chmod because `fchown` can clear setuid/setgid mode bits.
  const ownFd = Effect.fn("Host.ownFd")(function* (
    operation: string,
    target: string,
    fd: number,
    write: FileWrite | Owner,
  ) {
    if (write.uid !== undefined || write.gid !== undefined) {
      yield* onFd<void>(operation, target, (done) => {
        NodeFS.fchown(fd, write.uid ?? -1, write.gid ?? -1, (error) => done(error, undefined));
      });
    }
    yield* onFd<void>(operation, target, (done) => {
      NodeFS.fchmod(fd, write.mode, (error) => done(error, undefined));
    });
  });

  const writeAll = Effect.fnUntraced(function* (target: string, fd: number, bytes: Uint8Array) {
    let offset = 0;
    while (offset < bytes.length) {
      offset += yield* onFd<number>("write", target, (done) => {
        NodeFS.write(fd, bytes, offset, bytes.length - offset, null, (error, written) =>
          done(error, written),
        );
      });
    }
  });

  const replaceWith: Land<HostFsError> = (libc, rootFd, dirFd, temporary, name, target) => {
    const moved = libc.renameAt(rootFd, temporary, dirFd, name);
    return moved.ok ? Effect.void : Effect.fail(failedCall("rename", target, moved.errno));
  };

  const linkNew: Land<HostFsError | FileExists> = (
    libc,
    rootFd,
    dirFd,
    temporary,
    name,
    target,
  ) => {
    const linked = libc.linkAt(rootFd, temporary, dirFd, name);
    if (!linked.ok) {
      return Effect.fail(
        linked.errno === Native.EEXIST
          ? FileExists.make({ path: target })
          : failedCall("link", target, linked.errno),
      );
    }
    // File is already linked at `name`; ignore cleanup failures on the temp name.
    libc.unlinkAt(rootFd, temporary, 0);
    return Effect.void;
  };

  // Stage temp files at `rootFd` (not nested subdirs) so crash-recovery sweeps always find them; all ops use open dir fds to avoid symlink TOCTOU.
  const writeInto = Effect.fn("Host.writeInto")(function* <E, L>(
    libc: Native.Libc,
    rootFd: Native.DirFd,
    dirFd: Native.DirFd,
    name: string,
    target: string,
    write: FileWrite,
    land: Land<L>,
    feed: (fd: number) => Effect.Effect<number, E | HostFsError>,
  ) {
    const suffix = yield* Random.nextIntBetween(0, 2 ** 31);
    // Fixed-length temp name ensures any target filename up to `NAME_MAX` can be written.
    const temporary = `.alloco-${suffix.toString(36).padStart(6, "0")}.tmp`;
    const created = libc.createFileAt(rootFd, temporary, write.mode);
    if (!created.ok) return yield* failedCall("write", target, created.errno);
    const fd = created.value;
    let landed = false;
    return yield* Effect.gen(function* () {
      const bytes = yield* feed(fd);
      yield* ownFd("write", target, fd, write);
      yield* syncFd("write", target, fd);
      yield* land(libc, rootFd, dirFd, temporary, name, target);
      landed = true;
      yield* syncFd("write", target, dirFd);
      if (rootFd !== dirFd) yield* syncFd("write", target, rootFd);
      return bytes;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          libc.close(fd);
        }),
      ),
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) || landed
          ? Effect.void
          : Effect.sync(() => {
              libc.unlinkAt(rootFd, temporary, 0);
            }),
      ),
    );
  });

  const dirOps = (
    libc: Native.Libc,
    operation: string,
  ): PathGuard.DirOps<Native.DirFd, HostFsError> => ({
    openRoot: (target) => openDir(libc, operation, Native.AT_FDCWD, target, target),
    openChild: (parentFd, segment) =>
      openDir(libc, operation, parentFd, segment, `/proc/self/fd/${parentFd}/${segment}`),
    makeChildDir: (parentFd, segment, mode) => {
      const made = libc.mkdirAt(parentFd, segment, mode);
      if (made.ok) return Effect.succeed("created");
      if (made.errno === Native.EEXIST) return Effect.succeed("exists");
      return Effect.fail(failedCall(operation, segment, made.errno));
    },
    closeDir: (fd) =>
      Effect.sync(() => {
        libc.close(fd);
      }),
  });

  const verifyNoSymlinkPath: HostShape["verifyNoSymlinkPath"] = (rootDir, relPath, verifyOptions) =>
    Effect.flatMap(native.pipe(Effect.mapError(fsError("verify path", rootDir))), (libc) =>
      PathGuard.verify(dirOps(libc, "verify path"))(rootDir, relPath, verifyOptions),
    );

  const ensureNestedDir: HostShape["ensureNestedDir"] = (rootDir, relPath, owner) =>
    Effect.flatMap(native.pipe(Effect.mapError(fsError("ensure dir", rootDir))), (libc) =>
      PathGuard.verify(dirOps(libc, "ensure dir"))(rootDir, relPath, {
        createMissingDirs: true,
        dirMode: owner.mode,
        onCreated: (fd) => ownFd("ensure dir", rootDir, fd, owner),
      }).pipe(Effect.map((check) => check.created)),
    );

  const withDescent = <A, E>(
    libc: Native.Libc,
    operation: string,
    rootDir: string,
    segments: ReadonlyArray<string>,
    ends: { readonly missing: A; readonly other: Option.Option<A> },
    use: (fd: Native.DirFd, current: string, rootFd: Native.DirFd) => Effect.Effect<A, E>,
  ): Effect.Effect<A, E | HostFsError | SymlinkRefused> => {
    const notDirectory = (at: string) =>
      Option.match(ends.other, {
        onNone: () => HostFsError.make({ operation, path: at, detail: "not a directory" }),
        onSome: Effect.succeed,
      });
    let fd: Native.DirFd | undefined;
    let rootFd: Native.DirFd | undefined;
    const descend = Effect.gen(function* () {
      const root = yield* openDir(libc, operation, Native.AT_FDCWD, rootDir, rootDir);
      if (root._tag === "symlink") {
        return yield* SymlinkRefused.make({ root: rootDir, path: rootDir });
      }
      if (root._tag === "missing") return ends.missing;
      if (root._tag === "other") return yield* notDirectory(rootDir);
      let parent: Native.DirFd = root.dir;
      rootFd = root.dir;
      fd = parent;
      let current = rootDir;
      for (const segment of segments) {
        current = path.join(current, segment);
        const child: PathGuard.OpenResult<Native.DirFd> = yield* openDir(
          libc,
          operation,
          parent,
          segment,
          `/proc/self/fd/${parent}/${segment}`,
        );
        if (child._tag === "symlink") {
          return yield* SymlinkRefused.make({ root: rootDir, path: current });
        }
        if (child._tag === "missing") return ends.missing;
        if (child._tag === "other") return yield* notDirectory(current);
        if (parent !== root.dir) libc.close(parent);
        parent = child.dir;
        fd = parent;
      }
      return yield* use(parent, current, root.dir);
    });
    return descend.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (fd !== undefined) libc.close(fd);
          if (rootFd !== undefined && rootFd !== fd) libc.close(rootFd);
        }),
      ),
    );
  };

  const withParent = Effect.fn("Host.withParent")(function* <A, E>(
    operation: string,
    rootDir: string,
    relPath: string,
    onMissing: A,
    use: (
      fd: Native.DirFd,
      name: string,
      target: string,
      rootFd: Native.DirFd,
    ) => Effect.Effect<A, E>,
  ) {
    const libc = yield* native.pipe(Effect.mapError(fsError(operation, rootDir)));
    const segments = yield* PathGuard.segmentsOf(rootDir, relPath);
    const name = segments.at(-1);
    if (name === undefined) {
      return yield* HostFsError.make({
        operation,
        path: rootDir,
        detail: "The path does not have a file name.",
      });
    }
    return yield* withDescent(
      libc,
      operation,
      rootDir,
      segments.slice(0, -1),
      { missing: onMissing, other: Option.none() },
      (fd, at, rootFd) => use(fd, name, path.join(at, name), rootFd),
    );
  });

  const decodePathInfo = (
    operation: string,
    target: string,
    fields: {
      readonly type: PathInfo["type"];
      readonly size: number;
      readonly uid: number;
      readonly gid: number;
      readonly mode: number;
    },
  ): Effect.Effect<PathInfo, HostFsError> =>
    Effect.try({
      try: () => ({
        type: fields.type,
        size: fields.size,
        uid: hostUid(fields.uid),
        gid: hostGid(fields.gid),
        mode: FileMode.fromStat(fields.mode),
      }),
      catch: fsError(operation, target),
    });

  // Refuse `stat` results lacking uid/gid so an unowned entry is never treated as root.
  const infoOf = (target: string, info: FileSystem.File.Info) =>
    Option.match(Option.all({ uid: info.uid, gid: info.gid }), {
      onNone: () =>
        Effect.fail(HostFsError.make({ operation: "stat", path: target, detail: "no owner" })),
      onSome: ({ uid, gid }) =>
        decodePathInfo("stat", target, {
          type: info.type === "Directory" ? "directory" : info.type === "File" ? "file" : "other",
          size: Number(ByteSize.toBigInt(info.size)),
          uid,
          gid,
          mode: info.mode,
        }),
    });

  const lstatAt = (rootDir: string, fd: number, name: string, target: string) =>
    lstatOptional(`/proc/self/fd/${fd}/${name}`).pipe(
      Effect.mapError(fsError("stat", target)),
      Effect.flatMap(
        (found): Effect.Effect<Option.Option<PathInfo>, HostFsError | SymlinkRefused> => {
          if (Option.isNone(found)) return Effect.succeedNone;
          return found.value.type === "SymbolicLink"
            ? Effect.fail(SymlinkRefused.make({ root: rootDir, path: target }))
            : Effect.asSome(infoOf(target, found.value));
        },
      ),
    );

  const stampAt: HostShape["stampAt"] = (rootDir, relPath) =>
    withParent("stat", rootDir, relPath, Option.none<string>(), (fd, name) =>
      stampOf(`/proc/self/fd/${fd}/${name}`),
    );

  const statPath: HostShape["statPath"] = (rootDir, relPath) =>
    withParent("stat", rootDir, relPath, Option.none<PathInfo>(), (fd, name, target) =>
      lstatAt(rootDir, fd, name, target),
    );

  // Stream names from the pinned dir fd and skip non-UTF-8 entries (lossy decoding cannot address them safely).
  const readEntries = Effect.fn("Host.readEntries")(function* (
    fd: Native.DirFd,
    target: string,
    limit: number,
  ) {
    const first = yield* Walks.firstNames(fd, target, limit, (raw) => utf8Name(raw)[0], Str.Order);
    const found = yield* Effect.forEach(
      first.names,
      (name) =>
        Effect.all(
          [
            lstatOptional(`/proc/self/fd/${fd}/${name}`).pipe(
              Effect.mapError(fsError("list", target)),
            ),
            stampOf(`/proc/self/fd/${fd}/${name}`),
          ],
          { concurrency: 1 },
        ).pipe(
          Effect.flatMap(([info, stamp]): Effect.Effect<ReadonlyArray<DirEntry>, HostFsError> =>
            Option.isSome(info) && Option.isSome(stamp)
              ? Effect.map(entryOf(name, info.value, target, stamp.value), Arr.of)
              : Effect.succeed([]),
          ),
        ),
      { concurrency: 1 },
    );
    const listing: DirListing = {
      _tag: "listed",
      entries: Arr.flatten(found),
      truncated: first.more,
    };
    return listing;
  });

  const listDir: HostShape["listDir"] = Effect.fn("Host.listDir")(function* (
    rootDir,
    relPath,
    { limit },
  ) {
    const libc = yield* native.pipe(Effect.mapError(fsError("list", rootDir)));
    const segments = yield* PathGuard.segmentsOf(rootDir, relPath);
    return yield* withDescent<DirListing, HostFsError>(
      libc,
      "list",
      rootDir,
      segments,
      { missing: { _tag: "missing" }, other: Option.some({ _tag: "notDirectory" }) },
      (fd, target) => readEntries(fd, target, limit),
    );
  });

  const statRoot: HostShape["statRoot"] = Effect.fn("Host.statRoot")(function* (rootDir) {
    const libc = yield* native.pipe(Effect.mapError(fsError("stat", rootDir)));
    const opened = yield* openDir(libc, "stat", Native.AT_FDCWD, rootDir, rootDir);
    if (opened._tag === "missing") return Option.none<PathInfo>();
    if (opened._tag === "symlink")
      return yield* SymlinkRefused.make({ root: rootDir, path: rootDir });
    if (opened._tag === "other") {
      return yield* HostFsError.make({
        operation: "stat",
        path: rootDir,
        detail: "not a directory",
      });
    }
    const dir = opened.dir;
    // `/proc/self/fd/<dir>` stats the pinned inode rather than re-resolving `rootDir`.
    const info = yield* fs
      .stat(`/proc/self/fd/${dir}`)
      .pipe(
        Effect.mapError(fsError("stat", rootDir)),
        Effect.ensuring(Effect.sync(() => libc.close(dir))),
      );
    return yield* Effect.asSome(infoOf(rootDir, info));
  });

  const noParent: number | undefined = undefined;

  const requireParent =
    (operation: string, rootDir: string, relPath: string) => (written: number | undefined) =>
      written === undefined
        ? Effect.fail(
            HostFsError.make({
              operation,
              path: path.join(rootDir, relPath),
              detail: "no parent directory",
            }),
          )
        : Effect.succeed(written);

  const writeWhole = <L>(
    rootDir: string,
    relPath: string,
    content: Uint8Array,
    write: FileWrite,
    land: Land<L>,
  ) =>
    Effect.flatMap(native.pipe(Effect.mapError(fsError("write", rootDir))), (libc) =>
      withParent("write", rootDir, relPath, noParent, (fd, name, target, rootFd) =>
        writeInto(libc, rootFd, fd, name, target, write, land, (file) =>
          Effect.as(writeAll(target, file, content), content.length),
        ),
      ).pipe(Effect.flatMap(requireParent("write", rootDir, relPath)), Effect.asVoid),
    );

  const writeFileAt: HostShape["writeFileAt"] = (rootDir, relPath, content, write) =>
    writeWhole(rootDir, relPath, content, write, replaceWith);

  const createFileAt: HostShape["createFileAt"] = (rootDir, relPath, content, write) =>
    writeWhole(rootDir, relPath, content, write, linkNew);

  const writeStreamToFile: HostShape["writeStreamToFile"] = (rootDir, relPath, content, write) =>
    Effect.flatMap(native.pipe(Effect.mapError(fsError("write", rootDir))), (libc) =>
      withParent("write", rootDir, relPath, noParent, (fd, name, target, rootFd) =>
        writeInto(
          libc,
          rootFd,
          fd,
          name,
          target,
          write,
          write.createOnly === true ? linkNew : replaceWith,
          (file) => {
            let total = 0;
            return Bounded.each(content, (chunk) => {
              total += chunk.length;
              return total > write.maxBytes
                ? Effect.fail(
                    HostFsError.make({
                      operation: "write",
                      path: target,
                      detail: `larger than ${write.maxBytes} bytes`,
                    }),
                  )
                : writeAll(target, file, chunk);
            }).pipe(Effect.map(() => total));
          },
        ),
      ).pipe(Effect.flatMap(requireParent("write", rootDir, relPath))),
    );

  // Enforce `maxBytes` during read, not only via `fstat`, in case the file grows concurrently.
  const readBounded = Effect.fn("Host.readBounded")(function* (
    target: string,
    fd: number,
    maxBytes: number,
  ) {
    const limit = maxBytes + 1;
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    while (total < limit) {
      const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, limit - total));
      const read = yield* onFd<number>("read", target, (done) => {
        NodeFS.read(fd, buffer, 0, buffer.length, null, (error, bytesRead) =>
          done(error, bytesRead),
        );
      });
      if (read === 0) break;
      chunks.push(buffer.subarray(0, read));
      total += read;
    }
    if (total > maxBytes) {
      return yield* HostFsError.make({
        operation: "read",
        path: target,
        detail: `larger than ${maxBytes} bytes`,
      });
    }
    return new Uint8Array(Buffer.concat(chunks, total));
  });

  interface Opened {
    readonly libc: Native.Libc;
    readonly fd: number;
    readonly stat: NodeFS.Stats;
    readonly target: string;
  }

  /** Opens the regular file at `relPath` for reading through pinned parents; `None` if missing. */
  const openRegular = (rootDir: string, relPath: string) =>
    Effect.flatMap(native.pipe(Effect.mapError(fsError("read", rootDir))), (libc) =>
      withParent("read", rootDir, relPath, Option.none<Opened>(), (dirFd, name, target) =>
        Effect.gen(function* () {
          const opened = libc.openFileAt(dirFd, name);
          if (!opened.ok) {
            if (opened.errno === Native.ENOENT) return Option.none<Opened>();
            if (opened.errno === Native.ELOOP) {
              return yield* SymlinkRefused.make({ root: rootDir, path: target });
            }
            return yield* failedCall("read", target, opened.errno);
          }
          const fd = opened.value;
          return yield* Effect.gen(function* () {
            const stat = yield* onFd<NodeFS.Stats>("read", target, (done) => {
              NodeFS.fstat(fd, done);
            });
            if (!stat.isFile()) {
              return yield* FileUnreadable.make({ path: target, reason: "not a regular file" });
            }
            return Option.some<Opened>({ libc, fd, stat, target });
          }).pipe(Effect.onError(() => Effect.sync(() => libc.close(fd))));
        }),
      ),
    );

  const closeOpened = (opened: Option.Option<Opened>) =>
    Effect.sync(() => {
      if (Option.isSome(opened)) opened.value.libc.close(opened.value.fd);
    });

  const readFile: HostShape["readFile"] = (rootDir, relPath, { maxBytes }) =>
    Effect.acquireUseRelease(
      openRegular(rootDir, relPath),
      Effect.fn("Host.readFile")(function* (opened) {
        if (Option.isNone(opened)) return Option.none<FileRead>();
        const { fd, stat, target } = opened.value;
        if (stat.size > maxBytes) {
          return yield* FileUnreadable.make({
            path: target,
            reason: `larger than ${maxBytes} bytes`,
          });
        }
        const content = yield* readBounded(target, fd, maxBytes);
        const info = yield* decodePathInfo("read", target, {
          type: "file",
          size: content.length,
          uid: stat.uid,
          gid: stat.gid,
          mode: stat.mode,
        });
        return Option.some<FileRead>({ content, info });
      }),
      closeOpened,
    );

  const unlinkIn = (
    libc: Native.Libc,
    dirFd: Native.DirFd,
    name: string,
    flags: number,
    target: string,
  ): Effect.Effect<"removed" | "missing" | "kept", HostFsError> => {
    const unlinked = libc.unlinkAt(dirFd, name, flags);
    if (unlinked.ok) return Effect.succeed("removed");
    if (unlinked.errno === Native.ENOENT) return Effect.succeed("missing");
    if (unlinked.errno === Native.ENOTEMPTY || unlinked.errno === Native.EEXIST) {
      return Effect.succeed("kept");
    }
    return Effect.fail(failedCall("remove", target, unlinked.errno));
  };

  const removePath: HostShape["removePath"] = (rootDir, relPath) =>
    Effect.flatMap(native.pipe(Effect.mapError(fsError("remove", rootDir))), (libc) =>
      withParent("remove", rootDir, relPath, "missing" as const, (fd, name, target) =>
        Effect.gen(function* () {
          const found = yield* lstatAt(rootDir, fd, name, target);
          if (Option.isNone(found)) return "missing" as const;
          const flags = found.value.type === "directory" ? Native.AT_REMOVEDIR : 0;
          return yield* unlinkIn(libc, fd, name, flags, target);
        }),
      ),
    );

  const renameFileAt: HostShape["renameFileAt"] = (rootDir, from, to) =>
    Effect.flatMap(native.pipe(Effect.mapError(fsError("rename", rootDir))), (libc) =>
      withParent("rename", rootDir, from, "missing" as const, (fromFd, name, source) =>
        withParent("rename", rootDir, to, "missing" as const, (toFd, toName, target) =>
          Effect.gen(function* () {
            const found = yield* lstatAt(rootDir, fromFd, name, source);
            if (Option.isNone(found)) return "missing" as const;
            if (found.value.type !== "file") {
              return yield* HostFsError.make({
                operation: "rename",
                path: source,
                detail: "not a file",
              });
            }
            const moved = libc.renameAt(fromFd, name, toFd, toName, Native.RENAME_NOREPLACE);
            if (!moved.ok && moved.errno === Native.EEXIST) {
              return yield* FileExists.make({ path: target });
            }
            if (!moved.ok) return yield* failedCall("rename", target, moved.errno);
            yield* syncFd("rename", target, toFd);
            if (fromFd !== toFd) yield* syncFd("rename", source, fromFd);
            return "renamed" as const;
          }),
        ),
      ),
    );

  const withParentDir = Effect.fn("Host.withParentDir")(function* <A, E>(
    libc: Native.Libc,
    operation: string,
    target: string,
    use: (parentFd: Native.DirFd, name: string, parentPath: string) => Effect.Effect<A, E>,
  ) {
    const parentPath = path.dirname(target);
    const name = path.basename(target);
    const parent = yield* openDir(libc, operation, Native.AT_FDCWD, parentPath, parentPath);
    if (parent._tag === "symlink") {
      return yield* SymlinkRefused.make({ root: parentPath, path: parentPath });
    }
    if (parent._tag !== "directory") {
      return yield* HostFsError.make({
        operation,
        path: parentPath,
        detail: parent._tag === "missing" ? "no parent directory" : "not a directory",
      });
    }
    return yield* use(parent.dir, name, parentPath).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          libc.close(parent.dir);
        }),
      ),
    );
  });

  const removeEntry = Effect.fn("Host.removeEntry")(function* (
    libc: Native.Libc,
    parentFd: Native.DirFd,
    name: string,
    target: string,
    root: string,
  ) {
    const opened = libc.openDirAt(parentFd, name);
    if (opened.ok) {
      yield* Walks.clear(opened.value, target);
      return yield* unlinkIn(libc, parentFd, name, Native.AT_REMOVEDIR, target);
    }
    if (opened.errno === Native.ENOENT) return "missing" as const;
    if (opened.errno !== Native.ENOTDIR && opened.errno !== Native.ELOOP) {
      return yield* failedCall("remove", target, opened.errno);
    }
    const found = yield* lstatOptional(`/proc/self/fd/${parentFd}/${name}`).pipe(
      Effect.mapError(fsError("remove", target)),
    );
    if (Option.isSome(found) && found.value.type === "SymbolicLink") {
      return yield* SymlinkRefused.make({ root, path: target });
    }
    return yield* unlinkIn(libc, parentFd, name, 0, target);
  });

  const removeTree: HostShape["removeTree"] = Effect.fn("Host.removeTree")(function* (target) {
    const libc = yield* native.pipe(Effect.mapError(fsError("remove", target)));
    const parentPath = path.dirname(target);
    const exists = yield* lstatOptional(parentPath).pipe(
      Effect.mapError(fsError("remove", target)),
    );
    if (Option.isNone(exists)) return;
    yield* withParentDir(libc, "remove", target, (parentFd, name, root) =>
      Effect.asVoid(removeEntry(libc, parentFd, name, target, root)),
    );
  });

  const removeTreeAt: HostShape["removeTreeAt"] = (rootDir, relPath) =>
    Effect.flatMap(native.pipe(Effect.mapError(fsError("remove", rootDir))), (libc) =>
      withParent("remove", rootDir, relPath, "missing" as const, (fd, name, target) =>
        removeEntry(libc, fd, name, target, rootDir),
      ),
    );

  const streamFile: HostShape["streamFile"] = (rootDir, relPath, { size, grown, range }) => {
    const cut = grown === "cut";
    // A range or a cut ends where asked; a whole file must end where it was measured.
    const start = range?.offset ?? 0;
    const end = range === undefined ? size : start + range.length;
    const bounded = cut || range !== undefined;
    const unreadable = (target: string, reason: string) =>
      FileUnreadable.make({ path: target, reason });
    const opened = Effect.gen(function* () {
      const found = yield* Effect.acquireRelease(openRegular(rootDir, relPath), closeOpened);
      if (Option.isNone(found)) {
        return yield* unreadable(path.join(rootDir, relPath), "missing");
      }
      const { stat, target } = found.value;
      if (cut ? stat.size < size : stat.size !== size) {
        return yield* unreadable(target, `holds ${stat.size} bytes, not ${size}`);
      }
      return found.value;
    });
    const chunks = ({ fd, target }: Opened) =>
      Stream.paginate(start, (read: number) =>
        Effect.gen(function* () {
          const buffer = Buffer.allocUnsafe(
            bounded ? Math.min(READ_CHUNK_BYTES, end - read) : READ_CHUNK_BYTES,
          );
          const got =
            buffer.length === 0
              ? 0
              : yield* onFd<number>("read", target, (done) => {
                  NodeFS.read(fd, buffer, 0, buffer.length, read, (error, bytesRead) =>
                    done(error, bytesRead),
                  );
                });
          const total = read + got;
          if (got === 0 ? total !== end : total > end) {
            return yield* unreadable(target, "changed size while it was read");
          }
          const next: readonly [ReadonlyArray<Uint8Array>, Option.Option<number>] =
            got === 0
              ? [[], Option.none()]
              : [
                  [new Uint8Array(buffer.subarray(0, got))],
                  bounded && total === end ? Option.none() : Option.some(total),
                ];
          return next;
        }),
      );
    return Stream.unwrap(Effect.map(opened, chunks));
  };

  const ensureVolumeDir: HostShape["ensureVolumeDir"] = Effect.fn("Host.ensureVolumeDir")(
    function* (target, owner) {
      const operation = "ensure volume dir";
      const libc = yield* native.pipe(Effect.mapError(fsError(operation, target)));
      yield* withParentDir(libc, operation, target, (parentFd, name, root) =>
        Effect.gen(function* () {
          const made = libc.mkdirAt(parentFd, name, owner.mode);
          if (!made.ok && made.errno !== Native.EEXIST) {
            return yield* failedCall(operation, target, made.errno);
          }
          const opened = yield* openDir(
            libc,
            operation,
            parentFd,
            name,
            `/proc/self/fd/${parentFd}/${name}`,
          );
          if (opened._tag === "symlink") return yield* SymlinkRefused.make({ root, path: target });
          if (opened._tag !== "directory") {
            return yield* HostFsError.make({ operation, path: target, detail: "not a directory" });
          }
          yield* ownFd(operation, target, opened.dir, owner).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                libc.close(opened.dir);
              }),
            ),
          );
        }),
      );
    },
  );

  const openPipe: HostShape["openPipe"] = Effect.fn("Host.openPipe")(function* (target, owner) {
    const libc = yield* nativePipes.pipe(Effect.mapError(fsError("open", target)));
    const found = yield* lstatOptional(target).pipe(Effect.mapError(fsError("stat", target)));
    if (Option.isNone(found)) yield* Fifo.make(libc, target);
    const { fd, bytes } = yield* Fifo.reader(libc, target);
    yield* onFd<void>("chown", target, (done) => {
      NodeFS.fchown(fd, owner.uid, owner.gid, (error) => done(error, undefined));
    });
    const scope = yield* Effect.scope;
    const writing = yield* Scope.fork(scope);
    yield* Scope.provide(Fifo.writer(libc, target), writing);
    return { bytes, end: Scope.close(writing, Exit.void) };
  });

  return {
    acquireStoreLock,
    probeNode: inspection.probeNode,
    storageOf: inspection.storageOf,
    inMemory: inspection.inMemory,
    canClone: inspection.canClone,
    probeIpv6: inspection.probeIpv6,
    portsInUse: inspection.portsInUse,
    ensureVolumeDir,
    openPipe,
    setVolumeQuota: quota.setVolumeQuota,
    getVolumeQuotaUsage: quota.getVolumeQuotaUsage,
    getVolumeProject: quota.getVolumeProject,
    walkDiskUsage: diskUsage.walk,
    invalidateDiskUsageCache: diskUsage.invalidate,
    walkTree: (dir, visit, options) => Walks.measure(dir, undefined, visit, options),
    ensureNestedDir,
    writeFileAt,
    createFileAt,
    writeStreamToFile,
    renameFileAt,
    stampAt,
    verifyNoSymlinkPath,
    statPath,
    statRoot,
    listDir,
    readFile,
    openDownload: (root, relPath, size) =>
      Effect.flatMap(Effect.acquireRelease(openRegular(root, relPath), closeOpened), (opened) => {
        if (Option.isNone(opened) || opened.value.stat.size < size) {
          return Effect.fail(
            FileUnreadable.make({ path: relPath, reason: "changed before download" }),
          );
        }
        return Effect.succeed(opened.value.fd);
      }),
    streamFile,
    removePath,
    removeTree,
    removeTreeAt,
    readCgroupMetrics: inspection.readCgroupMetrics,
  } satisfies HostShape;
});
