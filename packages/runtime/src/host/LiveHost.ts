import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { FileMode } from "@alloco/contract";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Walks from "./DirectoryWalks.ts";
import * as Fifo from "./Fifo.ts";
import {
  FileExists,
  FileUnreadable,
  fsError,
  HostFsError,
  isSymlinkRefused,
  LockHeld,
  SymlinkRefused,
} from "./HostErrors.ts";
import type {
  ByteRange,
  DirEntry,
  DirListing,
  FileRead,
  FileWrite,
  Owner,
  PathInfo,
  Pipe,
  Removal,
} from "./HostResults.ts";
import * as Native from "./Native.ts";
import * as NodeInspection from "./NodeInspection.ts";
import { type HostGid, hostGid, type HostUid, hostUid } from "./Ownership.ts";
import * as PinnedPath from "./PinnedPath.ts";
import * as ProgramMount from "./ProgramMount.ts";
import * as ProjectQuota from "./ProjectQuota.ts";

export interface Options {
  /** Runs before each fsync of a write, for a test that breaks the disk there. */
  readonly beforeSync?: () => void;
  /** Where `/proc` and `/sys` are, for a test that makes its own. */
  readonly root?: string;
  readonly diskUsageMaxAgeMs?: number;
}

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
const NEW_FILE = O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | PinnedPath.O_CLOEXEC;
// Without O_NONBLOCK, opening a FIFO that nobody writes to never returns.
const READ = O_RDONLY | O_NOFOLLOW | O_NONBLOCK | PinnedPath.O_CLOEXEC;
const CHUNK_BYTES = 64 * 1024;
const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });
const DISK_USAGE_MAX_AGE_MS = 60_000;

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Nothing for a name that is not UTF-8: decoded with losses, it would name another file. */
const utf8Name = (raw: Buffer) => {
  try {
    return [strictUtf8.decode(raw)];
  } catch {
    return [];
  }
};

const attempt = <A>(operation: string, path: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) => (isSymlinkRefused(cause) ? cause : fsError(operation, path)(cause)),
  });

/**
 * Uninterruptible until the callback: a finalizer of the interrupted caller would otherwise close
 * the descriptor under a call still running, which then fails, or acts on a reused number.
 */
const onFd = <A>(
  operation: string,
  path: string,
  call: (done: (error: NodeJS.ErrnoException | null, value: A) => void) => void,
) =>
  Effect.uninterruptible(
    Effect.callback<A, HostFsError>((resume) => {
      call((error, value) =>
        resume(
          error === null ? Effect.succeed(value) : Effect.fail(fsError(operation, path)(error)),
        ),
      );
    }),
  );

const readAt = (path: string, fd: number, length: number, position: number | null) => {
  const buffer = Buffer.allocUnsafe(length);
  return Effect.map(
    onFd<number>("read", path, (done) => {
      NodeFS.read(fd, buffer, 0, length, position, (error, bytesRead) => done(error, bytesRead));
    }),
    (bytesRead) => new Uint8Array(buffer.subarray(0, bytesRead)),
  );
};

const writeAll = Effect.fnUntraced(function* (path: string, fd: number, bytes: Uint8Array) {
  let offset = 0;
  while (offset < bytes.length) {
    offset += yield* onFd<number>("write", path, (done) => {
      NodeFS.write(fd, bytes, offset, bytes.length - offset, null, (error, written) =>
        done(error, written),
      );
    });
  }
});

const infoOf = (stat: NodeFS.Stats): PathInfo => ({
  type: stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other",
  size: stat.size,
  uid: hostUid(stat.uid),
  gid: hostGid(stat.gid),
  mode: FileMode.fromStat(stat.mode),
});

const entryOf = (name: string, stat: NodeFS.Stats): DirEntry => ({
  name,
  type: stat.isSymbolicLink() ? "symlink" : infoOf(stat).type,
  size: stat.size,
  modifiedAt: Math.floor(stat.mtimeMs / 1000),
  mode: FileMode.fromStat(stat.mode),
});

type Parent = PinnedPath.Pin & { readonly name: string; readonly target: string };

/** The folder that holds `relPath`, open until the scope closes; `undefined` when it is missing. */
const parentOf = (operation: string, root: string, relPath: string) =>
  Effect.acquireRelease(
    attempt(operation, root, (): Parent | undefined => {
      const { segments, name } = PinnedPath.parentOf(root, relPath);
      const pin = PinnedPath.pin(root, segments);
      if (pin === undefined) return undefined;
      if (pin.missing.length === 0)
        return { ...pin, name, target: PinnedPath.join(pin.path, name) };
      PinnedPath.unpin(pin);
      return undefined;
    }),
    (parent) => Effect.sync(() => (parent === undefined ? undefined : PinnedPath.unpin(parent))),
  );

/** `undefined` when nothing is there. Refuses a symlink. */
const statIn = ({ dir, name, rootPath, target }: Parent) => {
  const stat = PinnedPath.lstat(PinnedPath.at(dir, name));
  if (stat?.isSymbolicLink() === true) {
    throw SymlinkRefused.make({ root: rootPath, path: target });
  }
  return stat;
};

const statPath = Effect.fn("Host.statPath")(function* (root: string, relPath: string) {
  const parent = yield* parentOf("stat", root, relPath);
  if (parent === undefined) return Option.none<PathInfo>();
  return yield* attempt("stat", parent.target, () =>
    Option.map(Option.fromUndefinedOr(statIn(parent)), infoOf),
  );
}, Effect.scoped);

/** Opens `relPath` for reading until the scope closes: `undefined` when missing, never a symlink. */
const openFile = Effect.fnUntraced(function* (root: string, relPath: string) {
  const parent = yield* parentOf("read", root, relPath);
  if (parent === undefined) return undefined;
  const { dir, name, target } = parent;
  const fd = yield* Effect.acquireRelease(
    attempt("read", target, () => {
      try {
        return NodeFS.openSync(PinnedPath.at(dir, name), READ);
      } catch (cause) {
        const code = Native.codeOf(cause);
        if (code === "ENOENT") return undefined;
        if (code !== "ELOOP") throw cause;
        throw SymlinkRefused.make({ root, path: target });
      }
    }),
    (opened) => Effect.sync(() => (opened === undefined ? undefined : NodeFS.closeSync(opened))),
  );
  if (fd === undefined) return undefined;
  const stat = yield* attempt("read", target, () => NodeFS.fstatSync(fd));
  if (!stat.isFile()) {
    return yield* FileUnreadable.make({ path: target, reason: "not a regular file" });
  }
  return { fd, stat, target };
});

/** At most `maxBytes`, whatever size the file said it has. */
const readFile = Effect.fn("Host.readFile")(function* (
  root: string,
  relPath: string,
  { maxBytes }: { readonly maxBytes: number },
) {
  const file = yield* openFile(root, relPath);
  if (file === undefined) return Option.none<FileRead>();
  const { fd, stat, target } = file;
  const tooLarge = FileUnreadable.make({ path: target, reason: `larger than ${maxBytes} bytes` });
  if (stat.size > maxBytes) return yield* tooLarge;
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  let isEnded = false;
  while (!isEnded) {
    const chunk = yield* readAt(target, fd, Math.min(CHUNK_BYTES, maxBytes + 1 - size), null);
    isEnded = chunk.length === 0;
    chunks.push(chunk);
    size += chunk.length;
    if (size > maxBytes) return yield* tooLarge;
  }
  const info = yield* attempt("read", target, () => ({ ...infoOf(stat), size }));
  return Option.some<FileRead>({ content: new Uint8Array(Buffer.concat(chunks, size)), info });
}, Effect.scoped);

/**
 * Streams a file that has exactly `size` bytes. With `grown: "cut"`, one that is longer by now, as
 * a log is, is sent up to `size`. `range` sends a part of it.
 */
const streamFile = (
  root: string,
  relPath: string,
  options: {
    readonly size: number;
    readonly grown?: "cut" | undefined;
    readonly range?: ByteRange | undefined;
  },
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { size, grown, range = { offset: 0, length: size } } = options;
      const file = yield* openFile(root, relPath);
      const unreadable = (reason: string) =>
        FileUnreadable.make({ path: file?.target ?? PinnedPath.join(root, relPath), reason });
      if (file === undefined) return yield* unreadable("missing");
      const { fd, stat, target } = file;
      if (grown === "cut" ? stat.size < size : stat.size !== size) {
        return yield* unreadable(`holds ${stat.size} bytes, not ${size}`);
      }
      const end = range.offset + range.length;
      return Stream.paginate(range.offset, (offset: number) =>
        Effect.gen(function* () {
          const chunk = yield* readAt(target, fd, Math.min(CHUNK_BYTES, end - offset), offset);
          const next = offset + chunk.length;
          if (chunk.length === 0 && next < end) {
            return yield* unreadable("changed size while it was read");
          }
          return [[chunk], next < end ? Option.some(next) : Option.none()] as const;
        }),
      );
    }),
  );

/** A descriptor of the file, open until the scope closes. The fake host answers its content. */
const openDownload = Effect.fn("Host.openDownload")(function* (
  root: string,
  relPath: string,
  size: number,
): Effect.fn.Return<
  number | Uint8Array,
  SymlinkRefused | HostFsError | FileUnreadable,
  Scope.Scope
> {
  const file = yield* openFile(root, relPath);
  if (file === undefined || file.stat.size < size) {
    return yield* FileUnreadable.make({ path: relPath, reason: "changed before download" });
  }
  return file.fd;
});

/** Which folders of `relPath` are `missing`, the outermost first. Fails on a symlink or a file. */
const verifyNoSymlinkPath = (root: string, relPath: string) =>
  attempt("verify path", root, () => {
    const pin = PinnedPath.pin(root, PinnedPath.segmentsOf(root, relPath));
    if (pin === undefined) throw new Error("root does not exist");
    PinnedPath.unpin(pin);
    return { missing: pin.missing };
  });

/** Makes the folders of `relPath` that are missing, for `owner`. Returns their paths. */
const ensureNestedDir = (root: string, relPath: string, owner: PinnedPath.Ownership) =>
  attempt("ensure dir", root, () => {
    const pin = PinnedPath.pin(root, PinnedPath.segmentsOf(root, relPath), owner);
    if (pin === undefined) throw new Error("root does not exist");
    PinnedPath.unpin(pin);
    return pin.created;
  });

/** Makes the directory `path`, or gives the one that is there to `owner`. */
const ensureVolumeDir = (path: string, owner: Owner) =>
  attempt("ensure volume dir", path, (): void => {
    const root = NodePath.dirname(path);
    const pin = PinnedPath.pin(root, [NodePath.basename(path)], owner);
    if (pin === undefined) throw new Error("no parent directory");
    try {
      PinnedPath.own(pin.dir, owner);
    } finally {
      PinnedPath.unpin(pin);
    }
  });

/** The first `limit` entries of a folder by name. */
const listDir = (root: string, relPath: string, { limit }: { readonly limit: number }) =>
  attempt("list", root, (): DirListing => {
    const pin = PinnedPath.pin(root, PinnedPath.segmentsOf(root, relPath));
    if (pin === undefined) return { _tag: "missing" };
    try {
      if (pin.missing.length > 0) return { _tag: "missing" };
      const folder = NodeFS.readdirSync(`/proc/self/fd/${pin.dir}`, { encoding: "buffer" });
      const names = folder.flatMap(utf8Name).toSorted((a, b) => (a < b ? -1 : 1));
      const entries = names.slice(0, limit).flatMap((name) => {
        const stat = PinnedPath.lstat(PinnedPath.at(pin.dir, name));
        return stat === undefined ? [] : [entryOf(name, stat)];
      });
      return { _tag: "listed", entries, truncated: names.length > limit };
    } finally {
      PinnedPath.unpin(pin);
    }
  }).pipe(
    Effect.catchIf(
      (error) => error._tag === "HostFsError" && error.detail === PinnedPath.NOT_A_DIRECTORY,
      () => Effect.succeed<DirListing>({ _tag: "notDirectory" }),
    ),
  );

/** Removes a file or a whole folder. Symlinks inside are removed, not followed. */
const removePath = Effect.fn("Host.removePath")(function* (root: string, relPath: string) {
  const parent = yield* parentOf("remove", root, relPath);
  if (parent === undefined) return "missing";
  const { dir, name, target } = parent;
  const stat = yield* attempt("remove", target, () => statIn(parent));
  if (stat === undefined) return "missing";
  const remove = Effect.tryPromise({
    try: () => NodeFS.promises.rm(PinnedPath.at(dir, name), { recursive: true, force: true }),
    catch: fsError("remove", target),
  });
  return yield* Effect.uninterruptible(remove).pipe(
    Effect.as<Removal>("removed"),
    Effect.catchIf(
      ({ detail }) => detail === "ENOTEMPTY",
      () => Effect.succeed<Removal>("kept"),
    ),
  );
}, Effect.scoped);

const removeTree = (path: string) =>
  Effect.asVoid(removePath(NodePath.dirname(path), NodePath.basename(path)));

/** Holds `flock` on `path` until the scope closes. */
const acquireStoreLock = Effect.fnUntraced(function* (path: string) {
  yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const fd = NodeFS.openSync(path, "a", PRIVATE_FILE);
        try {
          Native.lock(fd);
          return fd;
        } catch (cause) {
          NodeFS.closeSync(fd);
          throw cause;
        }
      },
      catch: (cause) =>
        Native.codeOf(cause) === "EAGAIN" ? LockHeld.make({ path }) : fsError("lock", path)(cause),
    }),
    (fd) => Effect.sync(() => NodeFS.closeSync(fd)),
  );
});

/** Opens the FIFO at `path` for reading, first making it for `owner` when it is missing. */
const openPipe = Effect.fn("Host.openPipe")(function* (
  path: string,
  owner: { readonly uid: HostUid; readonly gid: HostGid },
) {
  const libc = yield* Effect.mapError(Native.loadContainers, fsError("open", path));
  if (!NodeFS.existsSync(path)) yield* Fifo.make(libc, path);
  const { fd, bytes } = yield* Fifo.reader(libc, path);
  yield* Effect.try({
    try: () => NodeFS.fchownSync(fd, owner.uid, owner.gid),
    catch: fsError("chown", path),
  });
  // The pipe does not end while alloco itself has it open for writing.
  const scope = yield* Effect.scope;
  const writing = yield* Scope.fork(scope);
  yield* Scope.provide(Fifo.writer(libc, path), writing);
  const pipe: Pipe = { bytes, end: Scope.close(writing, Exit.void) };
  return pipe;
});

export const make = Effect.fnUntraced(function* (options: Options = {}) {
  const node = NodeInspection.make(options.root ?? "/");
  const usages = yield* Cache.makeWith((dir: string) => Walks.measure(dir), {
    capacity: Number.MAX_SAFE_INTEGER,
    timeToLive: (exit) =>
      Exit.isSuccess(exit) ? (options.diskUsageMaxAgeMs ?? DISK_USAGE_MAX_AGE_MS) : 0,
  });

  const sync = (path: string, fd: number) =>
    onFd<void>("write", path, (done) => {
      options.beforeSync?.();
      NodeFS.fsync(fd, (error) => done(error, undefined));
    });

  /**
   * Fills a temporary file at the root, where the sweep after a crash looks for leftovers, and
   * `land`s it at `relPath` once it is on disk.
   */
  const place = Effect.fnUntraced(function* <E, L>(
    root: string,
    relPath: string,
    write: FileWrite,
    fill: (fd: number, path: string) => Effect.Effect<number, E>,
    land: (from: string, to: string, path: string) => Effect.Effect<void, L>,
  ) {
    const parent = yield* parentOf("write", root, relPath);
    if (parent === undefined) {
      return yield* HostFsError.make({
        operation: "write",
        path: PinnedPath.join(root, relPath),
        detail: "no parent directory",
      });
    }
    const { target, name, dir } = parent;
    const random = yield* Random.nextIntBetween(0, 2 ** 31);
    const temporary = PinnedPath.at(
      parent.root,
      `.alloco-${random.toString(36).padStart(6, "0")}.tmp`,
    );
    const fd = yield* Effect.acquireRelease(
      attempt("write", target, () => NodeFS.openSync(temporary, NEW_FILE, write.mode)),
      (opened) =>
        Effect.sync(() => {
          NodeFS.closeSync(opened);
          NodeFS.rmSync(temporary, { force: true });
        }),
    );
    const bytes = yield* fill(fd, target);
    yield* attempt("write", target, () => PinnedPath.own(fd, write));
    yield* sync(target, fd);
    yield* land(temporary, PinnedPath.at(dir, name), target);
    yield* sync(target, dir);
    if (parent.root !== dir) yield* sync(target, parent.root);
    return bytes;
  }, Effect.scoped);

  const replace = (from: string, to: string, path: string) =>
    Effect.try({ try: () => NodeFS.renameSync(from, to), catch: fsError("rename", path) });

  const link = (from: string, to: string, path: string) =>
    Effect.try({
      try: () => NodeFS.linkSync(from, to),
      catch: (cause) =>
        Native.codeOf(cause) === "EEXIST"
          ? FileExists.make({ path })
          : fsError("link", path)(cause),
    });

  const whole = (content: Uint8Array) => (fd: number, path: string) =>
    Effect.as(writeAll(path, fd, content), content.length);

  return {
    acquireStoreLock,
    probeNode: node.probeNode,
    probeIpv6: node.probeIpv6,
    portsInUse: node.portsInUse,
    readCgroupMetrics: node.readCgroupMetrics,
    storageOf: NodeInspection.storageOf,
    inMemory: NodeInspection.inMemory,
    canClone: NodeInspection.canClone,
    /** Lets programs run from the directory `path`: on a filesystem mounted noexec, puts a tmpfs there. */
    allowPrograms: yield* ProgramMount.make,
    ensureVolumeDir,
    ensureNestedDir,
    verifyNoSymlinkPath,
    openPipe,
    setVolumeQuota: ProjectQuota.setVolumeQuota,
    getVolumeQuotaUsage: ProjectQuota.getVolumeQuotaUsage,
    getVolumeProject: ProjectQuota.getVolumeProject,
    /** The usage of `dir`, up to a minute old. */
    walkDiskUsage: (dir: string) => Cache.get(usages, dir),
    invalidateDiskUsageCache: (dir: string) => Cache.invalidate(usages, dir),
    walkTree: (dir: string, visit: Walks.Visit, walk?: Walks.WalkOptions) =>
      Walks.measure(dir, undefined, visit, walk),
    /** Replaces `relPath` whole, or not at all when it fails. A symlink there is replaced too. */
    writeFileAt: (root: string, relPath: string, content: Uint8Array, write: FileWrite) =>
      Effect.asVoid(place(root, relPath, write, whole(content), replace)),
    /** As `writeFileAt`, but fails with `FileExists` when anything is there. */
    createFileAt: (root: string, relPath: string, content: Uint8Array, write: FileWrite) =>
      Effect.asVoid(place(root, relPath, write, whole(content), link)),
    /** As `writeFileAt`. Fails when `content` is longer than `maxBytes`. */
    writeStreamToFile: <E>(
      root: string,
      relPath: string,
      content: Stream.Stream<Uint8Array, E>,
      write: FileWrite & { readonly maxBytes: number },
    ) =>
      place(
        root,
        relPath,
        write,
        (fd, path) => {
          let total = 0;
          const detail = `larger than ${write.maxBytes} bytes`;
          return Bounded.each(content, (chunk) => {
            total += chunk.length;
            return total > write.maxBytes
              ? Effect.fail(HostFsError.make({ operation: "write", path, detail }))
              : writeAll(path, fd, chunk);
          }).pipe(Effect.map(() => total));
        },
        replace,
      ),
    statPath,
    listDir,
    readFile,
    streamFile,
    openDownload,
    removePath,
    removeTree,
  };
});
