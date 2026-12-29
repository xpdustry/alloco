import { FileMode } from "@alloco/contract";
import * as BeforeCalls from "@alloco/core/fibers/BeforeCalls.ts";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type { Measured, Visit, Visited, WalkOptions } from "./DirectoryWalks.ts";
import { fence, Host, type HostShape } from "./Host.ts";
import {
  CgroupNotFound,
  FileExists,
  FileUnreadable,
  fsError,
  HostFsError,
  isSymlinkRefused,
  LockHeld,
  QuotaError,
  QuotaUnavailable,
  SymlinkRefused,
} from "./HostErrors.ts";
import type {
  CgroupMetrics,
  DirListing,
  FileWrite,
  NodeProbe,
  PathInfo,
  Removal,
  Storage,
} from "./HostResults.ts";
import type { ProjectAttr } from "./Native.ts";
import { HOST_ROOT_GID, HOST_ROOT_UID, type HostGid, type HostUid } from "./Ownership.ts";
import { join, NOT_A_DIRECTORY, type Ownership, parentOf, segmentsOf } from "./PinnedPath.ts";
import type { Limit } from "./ProjectQuota.ts";

const RWX = { r: true, w: true, x: true };
const RX = { r: true, x: true };
const DIRECTORY = FileMode.of({ owner: RWX, group: RX, other: RX });
const FILE = FileMode.of({ owner: { r: true, w: true }, group: { r: true }, other: { r: true } });
const SYMLINK = FileMode.of({ owner: RWX, group: RWX, other: RWX });
const ROOT = { uid: HOST_ROOT_UID, gid: HOST_ROOT_GID };

interface Common {
  readonly uid: HostUid;
  readonly gid: HostGid;
  readonly modifiedAt: number;
}
interface Folder extends Common {
  readonly type: "directory";
  readonly mode: Ownership["mode"];
}
interface PlainFile extends Common {
  readonly type: "file";
  readonly mode: FileMode.FileMode;
  readonly content: Uint8Array;
}
interface Symlink extends Common {
  readonly type: "symlink";
  readonly mode: FileMode.FileMode;
  readonly target: string;
}
type Entry = Folder | PlainFile | Symlink;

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
  cpu: { usageUsec: 0 },
  memory: { current: 0, max: 512 * 1024 * 1024, swapMax: 0, events: { oomKill: 0 } },
  io: { readBytes: 0, writeBytes: 0 },
  pids: { current: 1, max: 512 },
};

const NO_PROJECT: ProjectAttr = { projectId: 0, inherit: false };
const UNUSED: Measured = { bytesUsed: 0, inodesUsed: 1 };

const isBelow = (path: string, dir: string) => dir === "/" || path.startsWith(`${dir}/`);
const isWithin = (path: string, dir: string) => path === dir || isBelow(path, dir);
const dirname = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

const sizeOf = (entry: Entry) => {
  if (entry.type === "directory") return 0;
  return entry.type === "file" ? entry.content.byteLength : entry.target.length;
};

const infoOf = (entry: Folder | PlainFile): PathInfo => ({
  type: entry.type,
  size: sizeOf(entry),
  uid: entry.uid,
  gid: entry.gid,
  mode: FileMode.fromStat(entry.mode),
});

const done = (run: () => unknown) => Effect.asVoid(Effect.sync(run));

/** Sets `key`, or removes it for `undefined`. */
const setting =
  <Value>(map: Map<string, Value>, prefix = "") =>
  (key: string, value: Value | undefined) =>
    done(() =>
      value === undefined ? map.delete(`${prefix}${key}`) : map.set(`${prefix}${key}`, value),
    );

const make = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const now = () => Math.floor(clock.currentTimeMillisUnsafe() / 1000);
  const folder = (): Folder => ({ type: "directory", ...ROOT, mode: DIRECTORY, modifiedAt: now() });
  const entries = new Map<string, Entry>();
  const locks = new Set<string>();
  const pipes = new Map<string, Queue.Queue<Uint8Array, Cause.Done>>();
  const projects = new Map<string, ProjectAttr>();
  const limits = new Map<number, Limit>();
  const usages = new Map<string, Measured>();
  const cached = new Map<string, Measured>();
  const cgroups = new Map<string, CgroupMetrics>();
  const storages = new Map<string, Option.Option<Omit<Storage, "device">>>();
  const memory = new Map<string, boolean>();
  const clones = new Map<string, boolean>();
  const intercepts = new Map<string, Effect.Effect<void>>();
  const faults = new Map<string, string>();
  const heldPorts = { tcp: new Set<number>(), udp: new Set<number>() };
  let probe = healthyProbe;
  let quotaUnavailable: string | undefined;

  /** The value for the closest folder above `path`. */
  const closest = <Value>(map: ReadonlyMap<string, Value>, path: string) =>
    [...map].filter(([dir]) => isWithin(path, dir)).toSorted(([a], [b]) => b.length - a.length)[0];

  const below = (dir: string) => [...entries.keys()].filter((path) => isBelow(path, dir));

  /** What a test wants to happen just before `method` runs on a path. */
  const intercepted = (method: string, args: ReadonlyArray<unknown>) =>
    Effect.suspend(() => {
      const [root, relPath] = args;
      const path = typeof relPath === "string" ? join(String(root), relPath) : String(root);
      const key = `${method} ${path}`;
      const effect = intercepts.get(key) ?? Effect.void;
      intercepts.delete(key);
      return effect;
    });

  const attempt = <A>(operation: string, path: string, run: () => A) =>
    Effect.try({
      try: run,
      catch: (cause) => (isSymlinkRefused(cause) ? cause : fsError(operation, path)(cause)),
    });

  const breakOn = (kind: "quota" | "read" | "remove" | "write", root: string) => {
    const errno = faults.get(`${kind} ${root}`);
    if (errno !== undefined) throw new Error(errno);
  };

  /** What is at the end of `segments`, through real folders only. */
  const lookup = (root: string, segments: ReadonlyArray<string>) => {
    let path = root;
    for (const [index, name] of ["", ...segments].entries()) {
      if (index > 0) path = join(path, name);
      const entry = entries.get(path);
      if (entry === undefined) break;
      if (entry.type === "symlink") throw SymlinkRefused.make({ root, path });
      if (index === segments.length) return { path, entry };
      if (entry.type === "file") throw new Error(NOT_A_DIRECTORY);
    }
    return { path: segments.reduce(join, root), entry: undefined };
  };

  /** As `lookup`, for a path that must name something below the root. */
  const lookupBelow = (root: string, relPath: string) => {
    const { segments, name } = parentOf(root, relPath);
    return lookup(root, [...segments, name]);
  };

  const makeFolders = (root: string, relPath: string, owner?: Ownership) => {
    const missing: Array<string> = [];
    let path = root;
    for (const name of ["", ...segmentsOf(root, relPath)]) {
      if (name !== "") path = join(path, name);
      const entry = entries.get(path);
      if (entry?.type === "symlink") throw SymlinkRefused.make({ root, path });
      if (entry?.type === "file") throw new Error(NOT_A_DIRECTORY);
      if (entry === undefined) {
        if (path === root) throw new Error("root does not exist");
        missing.push(path);
      }
    }
    if (owner !== undefined) {
      for (const each of missing) {
        entries.set(each, { type: "directory", ...ROOT, ...owner, modifiedAt: now() });
      }
    }
    return missing;
  };

  const place = (root: string, relPath: string, content: Uint8Array, write: FileWrite) => {
    const { segments, name } = parentOf(root, relPath);
    breakOn("write", root);
    const parent = lookup(root, segments);
    if (parent.entry?.type !== "directory") throw new Error("no parent directory");
    const path = join(parent.path, name);
    if (entries.get(path)?.type === "directory") throw new Error("EISDIR");
    const { mode, uid = ROOT.uid, gid = ROOT.gid } = write;
    entries.set(path, {
      type: "file",
      mode,
      uid,
      gid,
      content: content.slice(),
      modifiedAt: now(),
    });
  };

  const writing = (root: string, relPath: string, run: () => void) =>
    attempt("write", join(root, relPath), run);

  const readable = (root: string, relPath: string) =>
    Effect.flatMap(
      attempt("read", join(root, relPath), () => lookupBelow(root, relPath)),
      ({ path, entry }) =>
        entry === undefined || entry.type === "file"
          ? Effect.succeed({ path, content: entry?.content, entry })
          : FileUnreadable.make({ path, reason: "not a regular file" }),
    );

  const projectAt = (path: string) => {
    const [dir, project = NO_PROJECT] = closest(projects, path) ?? [];
    return dir === path || project.inherit ? project : NO_PROJECT;
  };

  const visitedOf = (path: string, entry: Entry, options: WalkOptions | undefined): Visited => {
    const { type, uid, gid } = entry;
    const isDirectory = type === "directory";
    const size = isDirectory ? 4096 : sizeOf(entry);
    const visited = { type, size, uid, gid, nlink: isDirectory ? 2 : 1, inode: "" };
    return isDirectory || (type === "file" && options?.fileProjects === true)
      ? { ...visited, project: projectAt(path) }
      : visited;
  };

  const walk = (dir: string, visit?: Visit, options?: WalkOptions) =>
    Effect.try({
      try: () => {
        const top = entries.get(dir);
        if (top?.type !== "directory") throw new Error(top === undefined ? "ENOENT" : "ENOTDIR");
        for (const path of visit === undefined ? [] : [dir, ...below(dir).toSorted()]) {
          const entry = entries.get(path);
          const name = Buffer.from(path.slice(dir.length + 1));
          if (entry !== undefined) visit?.(name, visitedOf(path, entry, options));
        }
        return usages.get(dir) ?? UNUSED;
      },
      catch: fsError("walk", dir),
    });

  const onQuotas = <A>(path: string, run: () => A) =>
    Effect.suspend((): Effect.Effect<A, QuotaError | QuotaUnavailable> =>
      quotaUnavailable === undefined
        ? Effect.try({
            try: run,
            catch: (cause) =>
              QuotaError.make({
                path,
                operation: "quota",
                errno: cause instanceof Error ? cause.message : String(cause),
              }),
          })
        : QuotaUnavailable.make({ path, reason: quotaUnavailable }),
    );

  const removeAll = (path: string) => {
    // The kernel's record of the quota outlives the tree.
    for (const gone of [...below(path), path]) {
      entries.delete(gone);
      usages.delete(gone);
      projects.delete(gone);
    }
  };

  const removePath = (root: string, relPath: string) =>
    attempt("remove", join(root, relPath), (): Removal => {
      const { path, entry } = lookupBelow(root, relPath);
      const errno = faults.get(`remove ${root}`) ?? faults.get(`remove ${path}`);
      if (errno === "ENOTEMPTY" && entry !== undefined) return "kept";
      if (errno !== undefined) throw new Error(errno);
      if (entry === undefined) return "missing";
      removeAll(path);
      return "removed";
    });

  const host: HostShape = {
    acquireStoreLock: (path) =>
      Effect.acquireRelease(
        Effect.suspend(() =>
          locks.has(path) ? LockHeld.make({ path }) : done(() => locks.add(path)),
        ),
        () => done(() => locks.delete(path)),
      ),
    openPipe: Effect.fnUntraced(function* (path: string) {
      const pipe = yield* Effect.acquireRelease(
        Queue.unbounded<Uint8Array, Cause.Done>(),
        Queue.end,
      );
      pipes.set(path, pipe);
      return { bytes: Stream.fromQueue(pipe), end: Effect.asVoid(Queue.end(pipe)) };
    }),
    probeNode: () => Effect.sync(() => probe),
    probeIpv6: Effect.sync(() => probe.ipv6),
    portsInUse: Effect.sync(() => ({ tcp: new Set(heldPorts.tcp), udp: new Set(heldPorts.udp) })),
    storageOf: (path) =>
      Effect.suspend(() => {
        const [device, storage] = closest(storages, path) ?? [
          probe.storageHeadroom.device,
          Option.some(probe.storageHeadroom),
        ];
        return Option.isSome(storage)
          ? Effect.succeed({ ...storage.value, device })
          : HostFsError.make({ operation: "statfs", path, detail: "ENOENT" });
      }),
    inMemory: (path) => Effect.sync(() => closest(memory, path)?.[1] ?? true),
    allowPrograms: () => Effect.void,
    canClone: (from) => Effect.sync(() => closest(clones, from)?.[1] ?? true),
    setVolumeQuota: (dir, limit) =>
      onQuotas(dir, () => {
        breakOn("quota", dir);
        projects.set(dir, { projectId: limit.projectId, inherit: true });
        limits.set(limit.projectId, limit);
      }),
    getVolumeQuotaUsage: (dir, projectId) =>
      onQuotas(dir, () => {
        const limit = limits.get(projectId);
        if (limit === undefined) throw new Error("ESRCH");
        const { bytesUsed, inodesUsed } = usages.get(dir) ?? UNUSED;
        return { bytesUsed, inodesUsed, bytesCap: limit.bytesCap, inodesCap: limit.inodesCap };
      }),
    getVolumeProject: (dir) =>
      onQuotas(dir, () => {
        if (entries.get(dir)?.type !== "directory") throw new Error("ENOENT");
        return projects.get(dir) ?? NO_PROJECT;
      }),
    walkDiskUsage: (dir) =>
      Effect.suspend(() => {
        const known = cached.get(dir);
        if (known !== undefined) return Effect.succeed(known);
        return Effect.tap(walk(dir), (usage) => done(() => cached.set(dir, usage)));
      }),
    walkTree: walk,
    invalidateDiskUsageCache: (dir) => done(() => cached.delete(dir)),
    ensureVolumeDir: (path, owner) =>
      attempt("ensure volume dir", path, () => {
        const found = entries.get(path);
        if (found?.type === "symlink") throw SymlinkRefused.make({ root: dirname(path), path });
        if (found?.type === "file") throw new Error(NOT_A_DIRECTORY);
        const parent = dirname(path);
        if (!entries.has(parent)) entries.set(parent, folder());
        entries.set(path, { type: "directory", modifiedAt: now(), ...found, ...owner });
      }),
    ensureNestedDir: (root, relPath, owner) =>
      attempt("ensure dir", root, () => {
        breakOn("write", root);
        return makeFolders(root, relPath, owner);
      }),
    verifyNoSymlinkPath: (root, relPath) =>
      attempt("verify path", root, () => ({ missing: makeFolders(root, relPath) })),
    writeFileAt: (root, relPath, content, write) =>
      writing(root, relPath, () => place(root, relPath, content, write)),
    createFileAt: (root, relPath, content, write) =>
      Effect.andThen(
        Effect.suspend(() => {
          const path = join(root, relPath);
          return entries.has(path) ? FileExists.make({ path }) : Effect.void;
        }),
        writing(root, relPath, () => place(root, relPath, content, write)),
      ),
    writeStreamToFile: Effect.fnUntraced(function* <E>(
      root: string,
      relPath: string,
      content: Stream.Stream<Uint8Array, E>,
      write: FileWrite & { readonly maxBytes: number },
    ) {
      const path = join(root, relPath);
      yield* attempt("write", path, () => breakOn("write", root));
      const chunks: Array<Uint8Array> = [];
      let total = 0;
      const detail = `larger than ${write.maxBytes} bytes`;
      yield* Stream.runForEach(content, (chunk) => {
        chunks.push(chunk);
        total += chunk.length;
        return total > write.maxBytes
          ? HostFsError.make({ operation: "write", path, detail })
          : Effect.void;
      });
      const { mode, uid, gid } = write;
      const owner = {
        mode,
        ...(uid === undefined ? {} : { uid }),
        ...(gid === undefined ? {} : { gid }),
      };
      yield* attempt("write", path, () =>
        place(root, relPath, new Uint8Array(Buffer.concat(chunks)), owner),
      );
      return total;
    }),
    statPath: (root, relPath) =>
      attempt("stat", join(root, relPath), () =>
        Option.map(Option.fromUndefinedOr(lookupBelow(root, relPath).entry), infoOf),
      ),
    listDir: (root, relPath, { limit }) =>
      attempt("list", root, (): DirListing => {
        const { path, entry } = lookup(root, segmentsOf(root, relPath));
        if (entry === undefined) return { _tag: "missing" };
        if (entry.type === "file") return { _tag: "notDirectory" };
        const children = below(path).filter((child) => dirname(child) === path);
        const listed = children
          .toSorted()
          .slice(0, limit)
          .flatMap((child) => {
            const found = entries.get(child);
            if (found === undefined) return [];
            const { type, modifiedAt } = found;
            const mode = FileMode.fromStat(found.mode);
            return [
              {
                name: child.slice(join(path, "").length),
                type,
                size: sizeOf(found),
                modifiedAt,
                mode,
              },
            ];
          });
        return { _tag: "listed", entries: listed, truncated: children.length > limit };
      }),
    readFile: Effect.fnUntraced(function* (root, relPath, { maxBytes }) {
      yield* attempt("read", join(root, relPath), () => breakOn("read", root));
      const { path, entry } = yield* readable(root, relPath);
      if (entry === undefined) return Option.none();
      if (entry.content.byteLength > maxBytes) {
        return yield* FileUnreadable.make({ path, reason: `larger than ${maxBytes} bytes` });
      }
      return Option.some({ content: entry.content.slice(), info: infoOf(entry) });
    }),
    openDownload: (root, relPath, size) =>
      Effect.flatMap(readable(root, relPath), ({ path, content }) =>
        content === undefined || content.byteLength < size
          ? FileUnreadable.make({ path, reason: "changed before download" })
          : Effect.succeed(content),
      ),
    streamFile: (root, relPath, { size, grown, range = { offset: 0, length: size } }) =>
      Stream.fromEffect(
        Effect.flatMap(readable(root, relPath), ({ path, content }) => {
          if (content === undefined) return FileUnreadable.make({ path, reason: "missing" });
          const held = content.byteLength;
          return (grown === "cut" ? held < size : held !== size)
            ? FileUnreadable.make({ path, reason: `holds ${held} bytes, not ${size}` })
            : Effect.succeed(content.slice(range.offset, range.offset + range.length));
        }),
      ),
    removePath,
    removeTree: (path) =>
      Effect.asVoid(removePath(dirname(path), path.slice(path.lastIndexOf("/") + 1))),
    readCgroupMetrics: (path) =>
      Effect.suspend(() => {
        const metrics = cgroups.get(path);
        return metrics === undefined ? CgroupNotFound.make({ path }) : Effect.succeed(metrics);
      }),
  };

  const control = {
    setProbe: (partial: Partial<NodeProbe>) =>
      done(() => {
        probe = { ...probe, ...partial };
      }),
    holdPort: (protocol: "tcp" | "udp", port: number, held: boolean) =>
      done(() => (held ? heldPorts[protocol].add(port) : heldPorts[protocol].delete(port))),
    /** Mounts a filesystem at `path`; `None` is one that does not answer. */
    setStorage: setting(storages),
    /** Everything is in memory until this says otherwise. */
    setInMemory: setting(memory),
    /** Whether files below `path` can be cloned; they can by default. */
    setClones: setting(clones),
    setQuotaUnavailable: (reason: string | undefined) =>
      done(() => {
        quotaUnavailable = reason;
      }),
    quotaOf: (dir: string) => Effect.sync(() => limits.get(projects.get(dir)?.projectId ?? -1)),
    /** Changes the project of `dir` without changing the record of its quota. */
    setProjectOf: setting(projects),
    setUsage: setting(usages),
    entry: (path: string) => Effect.sync(() => entries.get(path)),
    addDirectory: (path: string) => done(() => entries.set(path, folder())),
    addFile: (
      path: string,
      content: Uint8Array = new Uint8Array(0),
      owner: Partial<Omit<PlainFile, "type" | "content">> = {},
    ) =>
      done(() =>
        entries.set(path, {
          type: "file",
          ...ROOT,
          mode: FILE,
          modifiedAt: now(),
          content,
          ...owner,
        }),
      ),
    addSymlink: (path: string, target: string) =>
      done(() =>
        entries.set(path, { type: "symlink", ...ROOT, mode: SYMLINK, modifiedAt: now(), target }),
      ),
    /** Writes into the open pipe at `path`; nothing when nobody has opened it. */
    feedPipe: (path: string, content: Uint8Array) =>
      Effect.suspend(() => {
        const pipe = pipes.get(path);
        return pipe === undefined ? Effect.void : Effect.asVoid(Queue.offer(pipe, content));
      }),
    setModifiedAt: (path: string, modifiedAt: number) =>
      done(() => {
        const found = entries.get(path);
        if (found !== undefined) entries.set(path, { ...found, modifiedAt });
      }),
    removeEntry: (path: string) => done(() => entries.delete(path)),
    /** Removes `path` and everything below it; false when it is not there. */
    removeTree: (path: string) =>
      Effect.sync(() => {
        for (const child of below(path)) entries.delete(child);
        return entries.delete(path);
      }),
    /** Moves a tree, replacing nothing, as the worker's rename does. */
    moveTree: (from: string, to: string) =>
      Effect.sync(() => {
        if (!entries.has(from) || entries.get(dirname(to))?.type !== "directory") return "missing";
        if (isBelow(to, from)) return "inside";
        if (entries.has(to)) return "exists";
        for (const [path, entry] of entries) {
          if (!isWithin(path, from)) continue;
          entries.delete(path);
          entries.set(`${to}${path.slice(from.length)}`, entry);
        }
        return "moved";
      }),
    setCgroup: setting(cgroups),
    updateCgroup: (path: string, update: (metrics: CgroupMetrics) => CgroupMetrics) =>
      done(() => {
        const metrics = cgroups.get(path);
        if (metrics !== undefined) cgroups.set(path, update(metrics));
      }),
    /** Runs `effect` once, just before the next `method` on `path`. */
    interceptOnce: (method: keyof HostShape, path: string, effect: Effect.Effect<void>) =>
      done(() => intercepts.set(`${method} ${path}`, effect)),
    /** These four fail with an errno until it is cleared with `undefined`. */
    failQuota: setting(faults, "quota "),
    failWrites: setting(faults, "write "),
    failReads: setting(faults, "read "),
    /** `ENOTEMPTY` keeps a tree, as a writer that refills it does. */
    failRemovals: setting(faults, "remove "),
  };

  return { host: fence(BeforeCalls.wrap(host, intercepted)), control };
});

export class FakeHostControl extends Context.Service<
  FakeHostControl,
  Effect.Success<typeof make>["control"]
>()("alloco/host/FakeHostControl") {}

export const layer = Layer.effectContext(
  Effect.map(make, ({ host, control }) =>
    Context.make(Host, host).pipe(Context.add(FakeHostControl, control)),
  ),
);
