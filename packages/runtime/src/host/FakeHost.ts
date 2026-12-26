import { FileMode } from "@alloco/contract";
import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import type { Measured, Visit, Visited, WalkOptions } from "./DirectoryWalks.ts";
import * as DiskUsageCache from "./DiskUsageCache.ts";
import { Host, fence } from "./Host.ts";
import {
  FileExists,
  FileUnreadable,
  CgroupNotFound,
  HostFsError,
  LockHeld,
  QuotaError,
  QuotaUnavailable,
  SymlinkRefused,
} from "./HostErrors.ts";
import type {
  CgroupMetrics,
  DirEntry,
  DirListing,
  DirMode,
  FileRead,
  FileWrite,
  HostShape,
  NodeProbe,
  PathInfo,
  QuotaUsage,
  Removal,
  Storage,
} from "./HostResults.ts";
import type { ProjectAttr } from "./Native.ts";
import { HOST_ROOT_GID, HOST_ROOT_UID, type HostGid, type HostUid } from "./Ownership.ts";
import * as PathGuard from "./PathGuard.ts";

const DIRECTORY = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: { r: true, x: true },
});
const FILE = FileMode.of({ owner: { r: true, w: true }, group: { r: true }, other: { r: true } });
const SYMLINK = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, w: true, x: true },
  other: { r: true, w: true, x: true },
});

type Entry =
  | {
      readonly type: "directory";
      readonly uid: HostUid;
      readonly gid: HostGid;
      readonly mode: DirMode;
      readonly modifiedAt: number;
    }
  | {
      readonly type: "file";
      readonly content: Uint8Array;
      readonly mode: FileMode.FileMode;
      readonly uid?: HostUid;
      readonly gid?: HostGid;
      readonly modifiedAt: number;
    }
  | { readonly type: "symlink"; readonly target: string; readonly modifiedAt: number };

const visitedOf = (entry: Entry): Visited =>
  entry.type === "directory"
    ? { type: "directory", size: 4096, uid: entry.uid, gid: entry.gid, nlink: 2, inode: "" }
    : entry.type === "file"
      ? {
          type: "file",
          size: entry.content.byteLength,
          uid: entry.uid ?? HOST_ROOT_UID,
          gid: entry.gid ?? HOST_ROOT_GID,
          nlink: 1,
          inode: "",
        }
      : {
          type: "symlink",
          size: Buffer.byteLength(entry.target),
          uid: HOST_ROOT_UID,
          gid: HOST_ROOT_GID,
          nlink: 1,
          inode: "",
        };

interface Quota {
  readonly projectId: number;
  readonly bytesCap: number;
  readonly inodesCap: number;
}

type Usage = Measured;

interface Shape {
  /** Simulates another process holding the store lock at `path`. */
  readonly holdForeignLock: (path: string) => Effect.Effect<void>;
  readonly heldLocks: Effect.Effect<ReadonlyArray<string>>;
  readonly setProbe: (probe: Partial<NodeProbe>) => Effect.Effect<void>;
  readonly holdPort: (protocol: "tcp" | "udp", port: number, held: boolean) => Effect.Effect<void>;
  /** Mounts a virtual filesystem at `path` (`None` makes `statfs` fail with `ENOENT`). */
  readonly setStorage: (
    path: string,
    storage: Option.Option<Omit<Storage, "device">>,
  ) => Effect.Effect<void>;
  /** Puts `path` and what is below it on a disk (`false`) or back in memory; memory by default. */
  readonly setInMemory: (path: string, inMemory: boolean) => Effect.Effect<void>;
  /** Whether files below `path` can be cloned; they can by default. */
  readonly setClones: (path: string, clones: boolean) => Effect.Effect<void>;
  readonly setQuotaUnavailable: (reason: string | undefined) => Effect.Effect<void>;
  readonly quotaOf: (dir: string) => Effect.Effect<Quota | undefined>;
  /** Overrides `dir`'s inode project attributes without changing quota records. */
  readonly setProjectOf: (
    dir: string,
    attr: { readonly projectId: number; readonly inherit: boolean } | undefined,
  ) => Effect.Effect<void>;
  readonly setUsage: (dir: string, usage: Usage) => Effect.Effect<void>;
  readonly entry: (path: string) => Effect.Effect<Entry | undefined>;
  readonly addDirectory: (path: string) => Effect.Effect<void>;
  readonly addFile: (
    path: string,
    content?: Uint8Array,
    owner?: { readonly uid: HostUid; readonly gid: HostGid; readonly mode?: FileMode.FileMode },
  ) => Effect.Effect<void>;
  readonly addSymlink: (path: string, target: string) => Effect.Effect<void>;
  /** Writes `content` into the open pipe at `path`; nothing when nobody has opened it. */
  readonly feedPipe: (path: string, content: Uint8Array) => Effect.Effect<void>;
  readonly setModifiedAt: (path: string, modifiedAt: number) => Effect.Effect<void>;
  readonly removeEntry: (path: string) => Effect.Effect<void>;
  /** Removes `path` and everything below it; false when it is not there. */
  readonly removeTree: (path: string) => Effect.Effect<boolean>;
  /** Moves `from` and everything below it, replacing nothing, as the worker's rename does. */
  readonly moveTree: (
    from: string,
    to: string,
  ) => Effect.Effect<"moved" | "missing" | "exists" | "inside">;
  readonly setCgroup: (path: string, metrics: CgroupMetrics) => Effect.Effect<void>;
  readonly updateCgroup: (
    path: string,
    update: (metrics: CgroupMetrics) => CgroupMetrics,
  ) => Effect.Effect<void>;
  /** Runs `effect` once before the next matching `operation` on `path` to inject concurrent interleavings. */
  readonly interceptOnce: (
    operation:
      | "setVolumeQuota"
      | "readFile"
      | "statPath"
      | "invalidateDiskUsageCache"
      | "removePath"
      | "removeTree"
      | "writeFileAt"
      | "storageOf",
    path: string,
    effect: Effect.Effect<void>,
  ) => Effect.Effect<void>;
  /** Injects `errno` on quota updates at `dir` until cleared with `undefined`. */
  readonly failQuota: (dir: string, errno: string | undefined) => Effect.Effect<void>;
  /** Injects `errno` on writes and directory creations under `root` until cleared with `undefined`. */
  readonly failWrites: (root: string, errno: string | undefined) => Effect.Effect<void>;
  /**
   * Injects `errno` on `removePath`, `removeTree` and `removeTreeAt` under `root` until cleared with `undefined`;
   * `removeTreeAt` also fails for `root` itself. `ENOTEMPTY` makes it keep an existing tree, as a concurrent writer would.
   */
  readonly failRemovals: (root: string, errno: string | undefined) => Effect.Effect<void>;
}

export class FakeHostControl extends Context.Service<FakeHostControl, Shape>()(
  "alloco/host/FakeHostControl",
) {}

const GiB = 1024 ** 3;

const healthyProbe: NodeProbe = {
  kernelVersion: "6.12.116+deb13-amd64",
  cgroup: { version: "2", cpu: true, memory: true, pids: true, io: true },
  lsm: { kind: "apparmor", detail: "AppArmor enabled" },
  projectQuota: { supported: true, fsType: "ext4", detail: "ext4 with project quotas" },
  portsFree: { http: true, https: true },
  ipv6: { addresses: [], defaultRoute: false },
  storageHeadroom: {
    device: "/",
    availableBytes: 100 * GiB,
    totalBytes: 200 * GiB,
    blockBytes: 4096,
    availableFiles: 10_000_000,
    totalFiles: 13_000_000,
  },
  routes: [
    { device: "eth0", destination: "0.0.0.0/0" },
    { device: "eth0", destination: "203.0.113.0/24" },
    { device: "docker0", destination: "172.17.0.0/16" },
  ],
};

export const freshCgroup: CgroupMetrics = {
  cpu: {
    usageUsec: 0,
    userUsec: 0,
    systemUsec: 0,
    nrPeriods: 0,
    nrThrottled: 0,
    throttledUsec: 0,
  },
  memory: {
    current: 0,
    max: 512 * 1024 * 1024,
    swapMax: 0,
    events: { low: 0, high: 0, max: 0, oom: 0, oomKill: 0 },
  },
  io: { readBytes: 0, writeBytes: 0 },
  pids: { current: 1, max: 512 },
};

const parentOf = (path: string) => {
  const parent = Str.replace(/\/[^/]*$/u, "")(path);
  return parent === "" ? "/" : parent;
};

const make = Effect.gen(function* () {
  // Read synchronously via `currentTimeMillisUnsafe()` to avoid adding an effect step per write that perturbs fiber interleaving in tests.
  const clock = yield* Clock.Clock;
  const nowSeconds = () => Math.floor(clock.currentTimeMillisUnsafe() / 1000);
  const foreignLocks = new Set<string>();
  const ownLocks = new Set<string>();
  const entries = new Map<string, Entry>();
  const projects = new Map<string, ProjectAttr>();
  const records = new Map<number, Quota>();
  const quotaOf = (dir: string) => {
    const attr = projects.get(dir);
    return attr === undefined ? undefined : records.get(attr.projectId);
  };
  const usages = new Map<string, Usage>();
  const cgroups = new Map<string, CgroupMetrics>();
  const intercepts = new Map<string, Effect.Effect<void>>();
  const failingQuotas = new Map<string, string>();
  const failingWrites = new Map<string, string>();
  const failingRemovals = new Map<string, string>();
  const writable = (operation: string, root: string, relPath: string) =>
    Effect.suspend(() => {
      const errno = failingWrites.get(root);
      return errno === undefined
        ? Effect.void
        : Effect.fail(
            HostFsError.make({ operation, path: joinVirtual(root, relPath), detail: errno }),
          );
    });
  let probe = healthyProbe;
  const pipes = new Map<string, Queue.Queue<Uint8Array, Cause.Done>>();
  const heldPorts = { tcp: new Set<number>(), udp: new Set<number>() };
  const storages = new Map<string, Option.Option<Omit<Storage, "device">>>();
  const memory = new Map<string, boolean>();
  const uncloneable = new Set<string>();
  let quotaUnavailable: string | undefined;

  const UNASSIGNED: ProjectAttr = { projectId: 0, inherit: false };
  /** A directory without a project of its own has the one it inherited when it was made. */
  const projectAt = (path: string): ProjectAttr => {
    for (let dir = path; dir !== "" && dir !== "/"; dir = dir.slice(0, dir.lastIndexOf("/"))) {
      const attr = projects.get(dir);
      if (attr !== undefined) return attr.inherit || dir === path ? attr : UNASSIGNED;
    }
    return UNASSIGNED;
  };

  const walk = (dir: string, visit?: Visit, options?: WalkOptions) =>
    Effect.suspend((): Effect.Effect<Measured, HostFsError> => {
      const entry = entries.get(dir);
      if (entry?.type !== "directory") {
        return Effect.fail(
          HostFsError.make({
            operation: "walk",
            path: dir,
            detail: entry === undefined ? "ENOENT" : "ENOTDIR",
          }),
        );
      }
      if (visit !== undefined) {
        const below = Arr.filter([...entries.keys()], (path) => path.startsWith(`${dir}/`));
        for (const path of [dir, ...Arr.sort(below, Str.Order)]) {
          const found = entries.get(path);
          if (found === undefined) continue;
          visit(Buffer.from(path === dir ? "" : path.slice(dir.length + 1)), {
            ...visitedOf(found),
            ...(found.type === "directory" ||
            (options?.fileProjects === true && found.type === "file")
              ? { project: projectAt(path) }
              : {}),
          });
        }
      }
      return Effect.succeed(usages.get(dir) ?? { bytesUsed: 0, inodesUsed: 1 });
    });

  const diskUsage = yield* DiskUsageCache.make((dir) => walk(dir));

  const typeOf = (path: string): PathGuard.EntryType | undefined => entries.get(path)?.type;
  const openVirtual = (path: string): PathGuard.OpenResult<string> => {
    const type = typeOf(path);
    if (type === undefined) return { _tag: "missing" };
    if (type === "directory") return { _tag: "directory", dir: path };
    return type === "symlink" ? { _tag: "symlink" } : { _tag: "other" };
  };
  const joinVirtual = (base: string, segment: string) =>
    Str.endsWith("/")(base) ? `${base}${segment}` : `${base}/${segment}`;

  const intercepted = (operation: string, path: string) =>
    Effect.suspend(() => {
      const key = `${operation} ${path}`;
      const effect = intercepts.get(key);
      intercepts.delete(key);
      return effect ?? Effect.void;
    });

  const requireQuotas = (dir: string) =>
    quotaUnavailable === undefined
      ? Effect.void
      : Effect.fail(QuotaUnavailable.make({ path: dir, reason: quotaUnavailable }));

  const infoOf = (entry: Exclude<Entry, { readonly type: "symlink" }>): PathInfo =>
    entry.type === "directory"
      ? {
          type: "directory",
          size: 0,
          uid: entry.uid,
          gid: entry.gid,
          mode: FileMode.fromStat(entry.mode),
        }
      : {
          type: "file",
          size: entry.content.byteLength,
          uid: entry.uid ?? HOST_ROOT_UID,
          gid: entry.gid ?? HOST_ROOT_GID,
          mode: entry.mode,
        };

  type Present = Exclude<Entry, { readonly type: "symlink" }>;

  const lookup = Effect.fnUntraced(function* (
    root: string,
    relPath: string,
  ): Effect.fn.Return<
    { readonly path: string; readonly found: Option.Option<Present> },
    SymlinkRefused | HostFsError
  > {
    const segments = yield* PathGuard.segmentsOf(root, relPath);
    const target = Arr.reduce(segments, root, joinVirtual);
    const missing = { path: target, found: Option.none<Present>() };
    let found = entries.get(root);
    let current = root;
    for (const [index, segment] of ["", ...segments].entries()) {
      if (index > 0) {
        current = joinVirtual(current, segment);
        found = entries.get(current);
      }
      if (found === undefined) return missing;
      if (found.type === "symlink") return yield* SymlinkRefused.make({ root, path: current });
      if (found.type === "file" && index < segments.length) {
        return yield* HostFsError.make({
          operation: "stat",
          path: current,
          detail: "not a directory",
        });
      }
    }
    return found === undefined || found.type === "symlink"
      ? missing
      : { path: target, found: Option.some(found) };
  });

  const childrenOf = (path: string) =>
    Arr.filter(Array.from(entries.keys()), Str.startsWith(`${path}/`));

  const stamps = new WeakMap<Entry, string>();
  const stampOf = (entry: Entry) => {
    const known = stamps.get(entry);
    if (known !== undefined) return known;
    const stamp = `${++stampCount}`;
    stamps.set(entry, stamp);
    return stamp;
  };
  let stampCount = 0;

  const entryOf = (name: string, entry: Entry): DirEntry => {
    const stamp = stampOf(entry);
    if (entry.type === "symlink") {
      const { modifiedAt } = entry;
      return { name, type: "symlink", size: entry.target.length, modifiedAt, mode: SYMLINK, stamp };
    }
    const info = infoOf(entry);
    return {
      name,
      type: info.type,
      size: info.size,
      modifiedAt: entry.modifiedAt,
      mode: info.mode,
      stamp,
    };
  };

  const listed = (path: string, limit: number): DirListing => {
    const prefix = Str.endsWith("/")(path) ? path : `${path}/`;
    const names = Arr.sort(
      Arr.filterMap(Array.from(entries.keys()), (key) => {
        if (!Str.startsWith(prefix)(key)) return Result.failVoid;
        const name = key.slice(prefix.length);
        return name === "" || Str.includes("/")(name) ? Result.failVoid : Result.succeed(name);
      }),
      Str.Order,
    );
    return {
      _tag: "listed",
      entries: Arr.flatMap(Arr.take(names, limit), (name) => {
        const entry = entries.get(`${prefix}${name}`);
        return entry === undefined ? [] : [entryOf(name, entry)];
      }),
      truncated: names.length > limit,
    };
  };

  const keeps = (path: string, info: PathInfo) =>
    info.type === "directory" && childrenOf(path).length > 0;

  const virtualOps: PathGuard.DirOps<string, HostFsError> = {
    openRoot: (target) => Effect.sync(() => openVirtual(target)),
    openChild: (parent, segment) => Effect.sync(() => openVirtual(joinVirtual(parent, segment))),
    makeChildDir: (parent, segment, mode) =>
      Effect.sync(() => {
        const target = joinVirtual(parent, segment);
        if (entries.has(target)) return "exists";
        entries.set(target, {
          type: "directory",
          uid: HOST_ROOT_UID,
          gid: HOST_ROOT_GID,
          mode,
          modifiedAt: nowSeconds(),
        });
        return "created";
      }),
    closeDir: () => Effect.void,
  };

  /** Linux moves a folder's mtime when an entry is created, renamed or removed in it. */
  const touchParent = (path: string) => {
    const parent = path.slice(0, path.lastIndexOf("/"));
    const found = entries.get(parent);
    if (found?.type === "directory") entries.set(parent, { ...found, modifiedAt: nowSeconds() });
  };

  const place = Effect.fn("FakeHost.place")(function* (
    root: string,
    relPath: string,
    content: Uint8Array,
    write: FileWrite,
  ): Effect.fn.Return<void, HostFsError | SymlinkRefused> {
    const segments = yield* PathGuard.segmentsOf(root, relPath);
    const parent = yield* lookup(root, Arr.join(Arr.dropRight(segments, 1), "/"));
    const target = joinVirtual(parent.path, segments.at(-1) ?? "");
    if (Option.isNone(parent.found) || parent.found.value.type !== "directory") {
      return yield* HostFsError.make({
        operation: "write",
        path: target,
        detail: "no parent directory",
      });
    }
    if (entries.get(target)?.type === "directory") {
      return yield* HostFsError.make({ operation: "rename", path: target, detail: "EISDIR" });
    }
    entries.set(target, {
      type: "file",
      content: content.slice(),
      ...write,
      modifiedAt: nowSeconds(),
    });
    touchParent(target);
  });

  const host: HostShape = {
    acquireStoreLock: (path) =>
      Effect.acquireRelease(
        Effect.suspend(() => {
          if (foreignLocks.has(path) || ownLocks.has(path)) {
            return Effect.fail(LockHeld.make({ path }));
          }
          ownLocks.add(path);
          return Effect.void;
        }),
        () =>
          Effect.sync(() => {
            ownLocks.delete(path);
          }),
      ),
    openPipe: (path) =>
      Effect.map(
        Effect.acquireRelease(
          Effect.tap(Queue.unbounded<Uint8Array, Cause.Done>(), (pipe) =>
            Effect.sync(() => pipes.set(path, pipe)),
          ),
          (pipe) =>
            Effect.andThen(
              Queue.end(pipe),
              Effect.sync(() => {
                if (pipes.get(path) === pipe) pipes.delete(path);
              }),
            ),
        ),
        (pipe) => ({ bytes: Stream.fromQueue(pipe), end: Effect.asVoid(Queue.end(pipe)) }),
      ),
    probeNode: () => Effect.sync(() => probe),
    probeIpv6: Effect.sync(() => probe.ipv6),
    portsInUse: Effect.sync(() => ({ tcp: new Set(heldPorts.tcp), udp: new Set(heldPorts.udp) })),
    storageOf: (path) =>
      Effect.andThen(
        intercepted("storageOf", path),
        Effect.suspend(() => {
          const mount = Arr.findFirst(
            [...storages.keys()].toSorted((a, b) => b.length - a.length),
            (at) => path === at || path.startsWith(`${at}/`),
          );
          const found = Option.match(mount, {
            onNone: () => Option.some(probe.storageHeadroom),
            onSome: (at) =>
              Option.map(storages.get(at) ?? Option.none(), (storage) => ({
                ...storage,
                device: at,
              })),
          });
          return Effect.fromOption(found).pipe(
            Effect.mapError(() =>
              HostFsError.make({ operation: "statfs", path, detail: "ENOENT" }),
            ),
          );
        }),
      ),
    inMemory: (path) =>
      Effect.sync(() => {
        const at = [...memory.keys()]
          .toSorted((a, b) => b.length - a.length)
          .find((each) => each === "/" || path === each || path.startsWith(`${each}/`));
        return at === undefined || memory.get(at) === true;
      }),
    canClone: (from) =>
      Effect.sync(() => !Arr.some([...uncloneable], (path) => from.startsWith(`${path}/`))),
    ensureVolumeDir: (path, owner) =>
      Effect.suspend((): Effect.Effect<void, HostFsError | SymlinkRefused> => {
        const found = entries.get(path);
        if (found?.type === "symlink") {
          return Effect.fail(SymlinkRefused.make({ root: parentOf(path), path }));
        }
        if (found?.type === "file") {
          return Effect.fail(
            HostFsError.make({ operation: "ensure volume dir", path, detail: "not a directory" }),
          );
        }
        entries.set(path, {
          type: "directory",
          ...owner,
          modifiedAt: found?.modifiedAt ?? nowSeconds(),
        });
        return Effect.void;
      }),
    setVolumeQuota: (dir, quota) =>
      requireQuotas(dir).pipe(
        Effect.andThen(intercepted("setVolumeQuota", dir)),
        Effect.andThen(
          Effect.suspend(() => {
            const errno = failingQuotas.get(dir);
            if (errno !== undefined) {
              return Effect.fail(QuotaError.make({ path: dir, operation: "quotactl_fd", errno }));
            }
            projects.set(dir, { projectId: quota.projectId, inherit: true });
            records.set(quota.projectId, quota);
            return Effect.void;
          }),
        ),
      ),
    getVolumeQuotaUsage: (dir, projectId) =>
      Effect.andThen(
        requireQuotas(dir),
        Effect.suspend(() => {
          // `Q_GETQUOTA` reads the project's quota record, not `dir`'s inode.
          const quota = records.get(projectId);
          if (quota === undefined) {
            return Effect.fail(
              QuotaError.make({ path: dir, operation: "quotactl_fd", errno: "ESRCH" }),
            );
          }
          const usage = usages.get(dir) ?? { bytesUsed: 0, inodesUsed: 1 };
          return Effect.succeed<QuotaUsage>({
            bytesUsed: usage.bytesUsed,
            inodesUsed: usage.inodesUsed,
            bytesCap: quota.bytesCap,
            inodesCap: quota.inodesCap,
          });
        }),
      ),
    getVolumeProject: (dir) =>
      Effect.andThen(
        requireQuotas(dir),
        Effect.suspend(() => {
          const found = entries.get(dir);
          if (found?.type !== "directory") {
            return Effect.fail(QuotaError.make({ path: dir, operation: "open", errno: "ENOENT" }));
          }
          return Effect.succeed(projects.get(dir) ?? { projectId: 0, inherit: false });
        }),
      ),
    walkDiskUsage: diskUsage.walk,
    walkTree: walk,
    invalidateDiskUsageCache: (dir) =>
      Effect.andThen(intercepted("invalidateDiskUsageCache", dir), diskUsage.invalidate(dir)),
    ensureNestedDir: (root, relPath, owner) =>
      Effect.andThen(
        writable("mkdir", root, relPath),
        Effect.map(
          PathGuard.verify(virtualOps)(root, relPath, {
            createMissingDirs: true,
            dirMode: owner.mode,
            onCreated: (dir) =>
              Effect.sync(() => {
                entries.set(dir, { type: "directory", ...owner, modifiedAt: nowSeconds() });
              }),
          }),
          (check) => check.created,
        ),
      ),
    writeFileAt: (root, relPath, content, write) =>
      intercepted("writeFileAt", joinVirtual(root, relPath)).pipe(
        Effect.andThen(writable("write", root, relPath)),
        Effect.andThen(place(root, relPath, content, write)),
      ),
    createFileAt: Effect.fn("FakeHost.createFileAt")(function* (root, relPath, content, write) {
      yield* intercepted("writeFileAt", joinVirtual(root, relPath));
      yield* writable("write", root, relPath);
      const segments = yield* PathGuard.segmentsOf(root, relPath);
      const target = Arr.reduce(segments, root, joinVirtual);
      if (entries.has(target)) return yield* FileExists.make({ path: target });
      yield* place(root, relPath, content, write);
    }),
    writeStreamToFile: Effect.fn("FakeHost.writeStreamToFile")(function* <E>(
      root: string,
      relPath: string,
      content: Stream.Stream<Uint8Array, E>,
      write: FileWrite & { readonly maxBytes: number; readonly createOnly?: boolean },
    ) {
      yield* writable("write", root, relPath);
      const chunks: Array<Uint8Array> = [];
      let total = 0;
      yield* Stream.runForEach(content, (chunk) => {
        total += chunk.length;
        if (total > write.maxBytes) {
          return Effect.fail(
            HostFsError.make({
              operation: "write",
              path: joinVirtual(root, relPath),
              detail: `larger than ${write.maxBytes} bytes`,
            }),
          );
        }
        chunks.push(chunk.slice());
        return Effect.void;
      });
      const joined = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        joined.set(chunk, offset);
        offset += chunk.length;
      }
      const target = joinVirtual(root, relPath);
      if (write.createOnly === true && entries.has(target)) {
        return yield* FileExists.make({ path: target });
      }
      yield* place(root, relPath, joined, write);
      return total;
    }),
    verifyNoSymlinkPath: PathGuard.verify(virtualOps),
    statPath: (root, relPath) =>
      Effect.flatMap(
        Effect.andThen(
          intercepted("statPath", joinVirtual(root, relPath)),
          PathGuard.segmentsOf(root, relPath),
        ),
        (segments) =>
          segments.length === 0
            ? Effect.fail(
                HostFsError.make({
                  operation: "stat",
                  path: root,
                  detail: "The path does not have a file name.",
                }),
              )
            : Effect.map(lookup(root, relPath), ({ found }) => Option.map(found, infoOf)),
      ),
    statRoot: (root) =>
      Effect.suspend((): Effect.Effect<Option.Option<PathInfo>, SymlinkRefused | HostFsError> => {
        const found = entries.get(root);
        if (found === undefined) return Effect.succeedNone;
        if (found.type === "symlink") return Effect.fail(SymlinkRefused.make({ root, path: root }));
        return found.type === "directory"
          ? Effect.succeedSome(infoOf(found))
          : Effect.fail(
              HostFsError.make({ operation: "stat", path: root, detail: "not a directory" }),
            );
      }),
    listDir: (root, relPath, { limit }) =>
      Effect.map(lookup(root, relPath), ({ path, found }): DirListing => {
        if (Option.isNone(found)) return { _tag: "missing" };
        return found.value.type === "directory" ? listed(path, limit) : { _tag: "notDirectory" };
      }),
    readFile: (root, relPath, { maxBytes }) =>
      Effect.flatMap(
        Effect.andThen(intercepted("readFile", joinVirtual(root, relPath)), lookup(root, relPath)),
        ({ path, found }) => {
          if (Option.isNone(found)) return Effect.succeed(Option.none<FileRead>());
          const entry = found.value;
          if (entry.type !== "file") {
            return Effect.fail(FileUnreadable.make({ path, reason: "not a regular file" }));
          }
          if (entry.content.byteLength > maxBytes) {
            return Effect.fail(
              FileUnreadable.make({ path, reason: `larger than ${maxBytes} bytes` }),
            );
          }
          return Effect.succeedSome({ content: entry.content.slice(), info: infoOf(entry) });
        },
      ),
    openDownload: (root, relPath, size) =>
      Effect.flatMap(lookup(root, relPath), ({ path, found }) => {
        if (
          Option.isNone(found) ||
          found.value.type !== "file" ||
          found.value.content.length < size
        ) {
          return Effect.fail(FileUnreadable.make({ path, reason: "changed before download" }));
        }
        return Effect.succeed(found.value.content);
      }),
    streamFile: (root, relPath, { size, grown, range }) =>
      Stream.unwrap(
        Effect.flatMap(lookup(root, relPath), ({ path, found }) => {
          if (Option.isNone(found)) {
            return Effect.fail(FileUnreadable.make({ path, reason: "missing" }));
          }
          const entry = found.value;
          if (entry.type !== "file") {
            return Effect.fail(FileUnreadable.make({ path, reason: "not a regular file" }));
          }
          const held = entry.content.byteLength;
          if (grown === "cut" ? held < size : held !== size) {
            return Effect.fail(
              FileUnreadable.make({ path, reason: `holds ${held} bytes, not ${size}` }),
            );
          }
          const start = range?.offset ?? 0;
          const end = range === undefined ? size : start + range.length;
          return Effect.succeed(Stream.make(entry.content.slice(start, end)));
        }),
      ),
    stampAt: (root, relPath) =>
      Effect.map(lookup(root, relPath), ({ found }) => Option.map(found, stampOf)),
    renameFileAt: Effect.fn("FakeHost.renameFileAt")(function* (root, from, to) {
      yield* writable("write", root, to);
      const source = yield* lookup(root, from);
      if (Option.isNone(source.found)) return "missing" as const;
      if (source.found.value.type !== "file") {
        return yield* HostFsError.make({
          operation: "rename",
          path: source.path,
          detail: "not a file",
        });
      }
      const target = yield* lookup(root, to);
      if (entries.has(target.path)) return yield* FileExists.make({ path: target.path });
      entries.set(target.path, source.found.value);
      entries.delete(source.path);
      touchParent(source.path);
      touchParent(target.path);
      return "renamed" as const;
    }),
    removePath: (root, relPath) =>
      Effect.andThen(
        intercepted("removePath", joinVirtual(root, relPath)),
        Effect.flatMap(lookup(root, relPath), ({ path, found }) => {
          const errno = failingRemovals.get(root);
          if (errno !== undefined) {
            return Effect.fail(HostFsError.make({ operation: "removePath", path, detail: errno }));
          }
          if (Option.isNone(found)) return Effect.succeed<Removal>("missing");
          if (keeps(path, infoOf(found.value))) return Effect.succeed<Removal>("kept");
          entries.delete(path);
          touchParent(path);
          return Effect.succeed<Removal>("removed");
        }),
      ),
    removeTree: (path) =>
      Effect.andThen(
        intercepted("removeTree", path),
        Effect.suspend((): Effect.Effect<void, HostFsError | SymlinkRefused> => {
          if (entries.get(path)?.type === "symlink") {
            return Effect.fail(SymlinkRefused.make({ root: parentOf(path), path }));
          }
          const errno = failingRemovals.get(parentOf(path));
          if (errno !== undefined) {
            return Effect.fail(HostFsError.make({ operation: "remove", path, detail: errno }));
          }
          for (const child of childrenOf(path)) entries.delete(child);
          entries.delete(path);
          return Effect.void;
        }),
      ),
    removeTreeAt: (root, relPath) =>
      Effect.flatMap(PathGuard.segmentsOf(root, relPath), (segments) =>
        segments.length === 0
          ? Effect.fail(
              HostFsError.make({
                operation: "remove",
                path: root,
                detail: "The path does not have a file name.",
              }),
            )
          : lookup(root, relPath),
      ).pipe(
        Effect.flatMap(({ path, found }) => {
          const errno = failingRemovals.get(root) ?? failingRemovals.get(path);
          if (errno === "ENOTEMPTY" && Option.isSome(found)) return Effect.succeed<Removal>("kept");
          if (errno !== undefined) {
            return Effect.fail(HostFsError.make({ operation: "remove", path, detail: errno }));
          }
          if (Option.isNone(found)) return Effect.succeed<Removal>("missing");
          // The kernel's quota record outlives the tree, but its usage and inodes go with it.
          for (const gone of [...childrenOf(path), path]) {
            entries.delete(gone);
            usages.delete(gone);
            projects.delete(gone);
          }
          return Effect.succeed<Removal>("removed");
        }),
      ),
    readCgroupMetrics: (path) =>
      Effect.suspend(() => {
        const metrics = cgroups.get(path);
        return metrics === undefined
          ? Effect.fail(CgroupNotFound.make({ path }))
          : Effect.succeed(metrics);
      }),
  };

  const control: Shape = {
    holdForeignLock: (path) =>
      Effect.sync(() => {
        foreignLocks.add(path);
      }),
    heldLocks: Effect.sync(() => [...ownLocks]),
    setProbe: (partial) =>
      Effect.sync(() => {
        probe = { ...probe, ...partial };
      }),
    holdPort: (protocol, port, held) =>
      Effect.sync(() => {
        if (held) heldPorts[protocol].add(port);
        else heldPorts[protocol].delete(port);
      }),
    setStorage: (path, storage) =>
      Effect.sync(() => {
        storages.set(path, storage);
      }),
    setInMemory: (path, inMemory) =>
      Effect.sync(() => {
        memory.set(path, inMemory);
      }),
    setClones: (path, clones) =>
      Effect.sync(() => {
        if (clones) uncloneable.delete(path);
        else uncloneable.add(path);
      }),
    setQuotaUnavailable: (reason) =>
      Effect.sync(() => {
        quotaUnavailable = reason;
      }),
    quotaOf: (dir) => Effect.sync(() => quotaOf(dir)),
    setProjectOf: (dir, attr) =>
      Effect.sync(() => {
        if (attr === undefined) projects.delete(dir);
        else projects.set(dir, attr);
      }),
    setUsage: (dir, usage) =>
      Effect.sync(() => {
        usages.set(dir, usage);
      }),
    entry: (path) => Effect.sync(() => entries.get(path)),
    addDirectory: (path) =>
      Effect.sync(() => {
        entries.set(path, {
          type: "directory",
          uid: HOST_ROOT_UID,
          gid: HOST_ROOT_GID,
          mode: DIRECTORY,
          modifiedAt: nowSeconds(),
        });
      }),
    addFile: (path, content = new Uint8Array(0), owner) =>
      Effect.sync(() => {
        entries.set(path, {
          type: "file",
          content,
          mode: FILE,
          ...owner,
          modifiedAt: nowSeconds(),
        });
      }),
    addSymlink: (path, target) =>
      Effect.sync(() => {
        entries.set(path, { type: "symlink", target, modifiedAt: nowSeconds() });
      }),
    feedPipe: (path, content) =>
      Effect.suspend(() => {
        const pipe = pipes.get(path);
        return pipe === undefined ? Effect.void : Effect.asVoid(Queue.offer(pipe, content));
      }),
    setModifiedAt: (path, modifiedAt) =>
      Effect.sync(() => {
        const found = entries.get(path);
        if (found !== undefined) entries.set(path, { ...found, modifiedAt });
      }),
    removeEntry: (path) =>
      Effect.sync(() => {
        entries.delete(path);
      }),
    removeTree: (path) =>
      Effect.sync(() => {
        const found = entries.delete(path);
        for (const each of entries.keys()) if (each.startsWith(`${path}/`)) entries.delete(each);
        return found;
      }),
    moveTree: (from, to) =>
      Effect.sync(() => {
        if (!entries.has(from) || entries.get(parentOf(to))?.type !== "directory") return "missing";
        if (to.startsWith(`${from}/`)) return "inside";
        if (entries.has(to)) return "exists";
        for (const [path, entry] of entries) {
          if (path !== from && !path.startsWith(`${from}/`)) continue;
          entries.delete(path);
          entries.set(`${to}${path.slice(from.length)}`, entry);
        }
        return "moved";
      }),
    setCgroup: (path, metrics) =>
      Effect.sync(() => {
        cgroups.set(path, metrics);
      }),
    updateCgroup: (path, update) =>
      Effect.sync(() => {
        const metrics = cgroups.get(path);
        if (metrics !== undefined) cgroups.set(path, update(metrics));
      }),
    interceptOnce: (operation, path, effect) =>
      Effect.sync(() => {
        intercepts.set(`${operation} ${path}`, effect);
      }),
    failQuota: (dir, errno) =>
      Effect.sync(() => {
        if (errno === undefined) failingQuotas.delete(dir);
        else failingQuotas.set(dir, errno);
      }),
    failWrites: (root, errno) =>
      Effect.sync(() => {
        if (errno === undefined) failingWrites.delete(root);
        else failingWrites.set(root, errno);
      }),
    failRemovals: (root, errno) =>
      Effect.sync(() => {
        if (errno === undefined) failingRemovals.delete(root);
        else failingRemovals.set(root, errno);
      }),
  };

  return { host: fence(host), control };
});

export const layer = Layer.effectContext(
  Effect.map(make, ({ host, control }) =>
    Context.make(Host, host).pipe(Context.add(FakeHostControl, control)),
  ),
);
