import type { FileMode } from "@alloco/contract";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type { CpuStat, IoStat, MemoryEvents } from "./CgroupParse.ts";
import type { Measured, Visit, WalkOptions } from "./DirectoryWalks.ts";
import type {
  CgroupNotFound,
  FileExists,
  FileUnreadable,
  HostFsError,
  LockHeld,
  QuotaError,
  QuotaUnavailable,
  SymlinkRefused,
} from "./HostErrors.ts";
import type { ProjectAttr, QuotaUsage } from "./Native.ts";
import type { HostGid, HostUid } from "./Ownership.ts";
import type { Route } from "./Proc.ts";

export type { ProjectAttr, QuotaUsage };

export type Lsm = "apparmor" | "selinux" | "none";

export interface Ipv6Probe {
  /** Global unicast addresses, excluding ULA `fc00::/7`. */
  readonly addresses: ReadonlyArray<string>;
  readonly defaultRoute: boolean;
}

export const hasPublicIpv6 = (probe: Ipv6Probe) => probe.addresses.length > 0 && probe.defaultRoute;

export interface NodeProbe {
  readonly kernelVersion: string;
  readonly cgroup: {
    readonly version: "2" | "1" | "none";
    readonly cpu: boolean;
    readonly memory: boolean;
    readonly pids: boolean;
    readonly io: boolean;
  };
  readonly lsm: { readonly kind: Lsm; readonly detail: string };
  readonly projectQuota: {
    readonly supported: boolean;
    readonly fsType: string;
    readonly detail: string;
  };
  readonly portsFree: { readonly http: boolean; readonly https: boolean };
  readonly ipv6: Ipv6Probe;
  readonly storageHeadroom: Storage;
  /** The host's IPv4 routes, project bridges' included. */
  readonly routes: ReadonlyArray<Route>;
}

export interface DiskUsage extends Measured {
  readonly measuredAt: number;
}

export interface CgroupMetrics {
  readonly cpu: CpuStat | null;
  readonly memory: {
    readonly current: number | null;
    /** `"max"` for unlimited; `null` if missing or unreadable. */
    readonly max: number | "max" | null;
    readonly swapMax: number | "max" | null;
    readonly events: MemoryEvents | null;
  };
  readonly io: IoStat | null;
  readonly pids: { readonly current: number | null; readonly max: number | "max" | null };
}

export interface PathCheck {
  readonly missing: ReadonlyArray<string>;
  readonly created: ReadonlyArray<string>;
}

export interface PathInfo {
  readonly type: "directory" | "file" | "other";
  readonly size: number;
  readonly uid: HostUid;
  readonly gid: HostGid;
  readonly mode: FileMode.FileMode;
}

/** `length` bytes from `offset`, as an HTTP `Range` asks for. */
export interface ByteRange {
  readonly offset: number;
  readonly length: number;
}

export interface FileRead {
  readonly content: Uint8Array;
  readonly info: PathInfo;
}

export type Removal = "removed" | "kept" | "missing";

export interface DirEntry {
  readonly name: string;
  readonly type: "file" | "directory" | "symlink" | "other";
  readonly size: number;
  /** Epoch seconds. */
  readonly modifiedAt: number;
  readonly mode: FileMode.FileMode;
  /** Device, inode, change time in nanoseconds and size. A person cannot set the change time. */
  readonly stamp: string;
}

export type DirListing =
  | {
      readonly _tag: "listed";
      readonly entries: ReadonlyArray<DirEntry>;
      readonly truncated: boolean;
    }
  | { readonly _tag: "missing" }
  | { readonly _tag: "notDirectory" };

export interface FileWrite {
  readonly mode: FileMode.FileMode;
  readonly uid?: HostUid;
  readonly gid?: HostGid;
}

export interface Owner {
  readonly uid: HostUid;
  readonly gid: HostGid;
  readonly mode: DirMode;
}

export type DirMode = FileMode.FileMode | FileMode.DirectoryMode;

export interface Storage {
  /** Filesystem identifier (`st_dev`). */
  readonly device: string;
  readonly availableBytes: number;
  readonly totalBytes: number;
  readonly blockBytes: number;
  readonly availableFiles: number;
  readonly totalFiles: number;
}

export interface HostPortsInUse {
  readonly tcp: ReadonlySet<number>;
  readonly udp: ReadonlySet<number>;
}

export interface Pipe {
  /** What is written into the pipe, until `end` and the last other writer closing it. */
  readonly bytes: Stream.Stream<Uint8Array, HostFsError>;
  /** Lets `bytes` end: until then the pipe waits for a writer that has not opened it yet. */
  readonly end: Effect.Effect<void>;
}

export interface HostShape {
  /** Acquires `flock(LOCK_EX | LOCK_NB)` until the scope closes. */
  readonly acquireStoreLock: (
    path: string,
  ) => Effect.Effect<void, LockHeld | HostFsError, Scope.Scope>;
  readonly probeNode: (options: {
    readonly volumesDir: string;
    readonly gatewayPorts: { readonly httpPort: number; readonly httpsPort: number };
  }) => Effect.Effect<NodeProbe>;
  readonly storageOf: (path: string) => Effect.Effect<Storage, HostFsError>;
  /** Whether `path` is on a filesystem kept in memory (tmpfs or ramfs), never written to a disk. */
  readonly inMemory: (path: string) => Effect.Effect<boolean, HostFsError>;
  /** Whether files below `from` can be cloned into the directory `into`, sharing their blocks. */
  readonly canClone: (from: string, into: string) => Effect.Effect<boolean, HostFsError>;
  readonly probeIpv6: Effect.Effect<Ipv6Probe>;
  readonly portsInUse: Effect.Effect<HostPortsInUse>;
  /** Opens or creates `path` via its parent handle, refusing symlinks, and applies `options` owner/mode even if it already existed. */
  readonly ensureVolumeDir: (
    path: string,
    options: Owner,
  ) => Effect.Effect<void, HostFsError | SymlinkRefused>;
  /** Walks or creates `relPath` under `root` via pinned handles, refusing symlinks/files. Applies `options` only to newly created directories and returns them outermost-first. */
  readonly ensureNestedDir: (
    root: string,
    relPath: string,
    options: Owner,
  ) => Effect.Effect<ReadonlyArray<string>, HostFsError | SymlinkRefused>;
  /** Opens the FIFO at `path` for reading, first making it for `owner` when it is missing. */
  readonly openPipe: (
    path: string,
    owner: { readonly uid: HostUid; readonly gid: HostGid },
  ) => Effect.Effect<Pipe, HostFsError, Scope.Scope>;
  /** Assigns project ID, inherit flag, and byte/inode limits on `dir`. */
  readonly setVolumeQuota: (
    dir: string,
    options: { readonly projectId: number; readonly bytesCap: number; readonly inodesCap: number },
  ) => Effect.Effect<void, QuotaUnavailable | QuotaError>;
  /** Reads the filesystem quota record for `projectId` (`Q_GETQUOTA`); does not inspect `dir`'s own inode. */
  readonly getVolumeQuotaUsage: (
    dir: string,
    projectId: number,
  ) => Effect.Effect<QuotaUsage, QuotaUnavailable | QuotaError>;
  /** Reads `dir`'s inode project attributes (`FS_IOC_FSGETXATTR`). */
  readonly getVolumeProject: (
    dir: string,
  ) => Effect.Effect<ProjectAttr, QuotaUnavailable | QuotaError>;
  /** Runs a cached, bounded `lstat`-only disk usage walk; returns `unmeasured` if limits are hit. */
  readonly walkDiskUsage: (
    dir: string,
    options?: { readonly maxAgeMs?: number },
  ) => Effect.Effect<DiskUsage, HostFsError>;
  readonly invalidateDiskUsageCache: (dir: string) => Effect.Effect<void>;
  /** Runs an uncached disk usage walk, passing every measured entry to `visit`. */
  readonly walkTree: (
    dir: string,
    visit: Visit,
    options?: WalkOptions,
  ) => Effect.Effect<Measured, HostFsError>;
  /** Atomically replaces `relPath` under `root` via pinned parent handle (`O_EXCL` temp -> write -> chown/chmod -> fsync -> `renameat` -> dir fsync). */
  readonly writeFileAt: (
    root: string,
    relPath: string,
    content: Uint8Array,
    options: FileWrite,
  ) => Effect.Effect<void, HostFsError | SymlinkRefused>;
  /** Like `writeFileAt`, but uses `linkat` so any existing entry (including a symlink) fails with `FileExists`. */
  readonly createFileAt: (
    root: string,
    relPath: string,
    content: Uint8Array,
    options: FileWrite,
  ) => Effect.Effect<void, HostFsError | SymlinkRefused | FileExists>;
  /** Streaming variant of `writeFileAt`; aborts and removes the temp file if input exceeds `maxBytes`. */
  readonly writeStreamToFile: <E>(
    root: string,
    relPath: string,
    content: Stream.Stream<Uint8Array, E>,
    options: FileWrite & { readonly maxBytes: number; readonly createOnly?: boolean },
  ) => Effect.Effect<number, E | HostFsError | SymlinkRefused | FileExists>;
  /** Verifies every component of `relPath` under `root` is a real directory via pinned handles, optionally creating missing ones. */
  readonly verifyNoSymlinkPath: (
    root: string,
    relPath: string,
    options?: {
      readonly createMissingDirs?: boolean;
      readonly dirMode?: DirMode;
    },
  ) => Effect.Effect<PathCheck, SymlinkRefused | HostFsError>;
  /** `lstat`s `relPath` under `root` via pinned handles, refusing symlinks; returns `None` if missing. */
  readonly statPath: (
    root: string,
    relPath: string,
  ) => Effect.Effect<Option.Option<PathInfo>, SymlinkRefused | HostFsError>;
  /** Opens `root` with `O_DIRECTORY | O_NOFOLLOW` and stats that descriptor; returns `None` if missing. */
  readonly statRoot: (
    root: string,
  ) => Effect.Effect<Option.Option<PathInfo>, SymlinkRefused | HostFsError>;
  /** Lists `relPath` under `root` (`""` for `root`) via pinned `O_DIRECTORY | O_NOFOLLOW` handles. */
  readonly listDir: (
    root: string,
    relPath: string,
    options: { readonly limit: number },
  ) => Effect.Effect<DirListing, SymlinkRefused | HostFsError>;
  /** Reads a regular file under `root` via `O_NOFOLLOW`; fails with `FileUnreadable` for non-files or sizes over `maxBytes`. */
  readonly readFile: (
    root: string,
    relPath: string,
    options: { readonly maxBytes: number },
  ) => Effect.Effect<Option.Option<FileRead>, SymlinkRefused | HostFsError | FileUnreadable>;
  /**
   * Streams a regular file under `root` that holds exactly `size` bytes, opened `O_NOFOLLOW` via
   * pinned handles. Fails with `FileUnreadable` when it is missing, not a regular file, or another
   * size, before or while it is read. With `grown: "cut"`, a file that grew since it was measured
   * (a log still written to) is sent up to `size` instead; one that shrank still fails. `range`
   * sends only `length` bytes from `offset`, within `size`.
   */
  readonly streamFile: (
    root: string,
    relPath: string,
    options: {
      readonly size: number;
      readonly grown?: "cut" | undefined;
      readonly range?: ByteRange | undefined;
    },
  ) => Stream.Stream<Uint8Array, SymlinkRefused | HostFsError | FileUnreadable>;
  readonly openDownload: (
    root: string,
    relPath: string,
    size: number,
  ) => Effect.Effect<
    number | Uint8Array,
    SymlinkRefused | HostFsError | FileUnreadable,
    Scope.Scope
  >;
  /** The `DirEntry.stamp` of `relPath` under `root`, or `None` when it is missing. */
  readonly stampAt: (
    root: string,
    relPath: string,
  ) => Effect.Effect<Option.Option<string>, HostFsError | SymlinkRefused>;
  /** Renames a file via `renameat2(RENAME_NOREPLACE)` on pinned parents; `FileExists` if `to` exists. */
  readonly renameFileAt: (
    root: string,
    from: string,
    to: string,
  ) => Effect.Effect<"renamed" | "missing", HostFsError | SymlinkRefused | FileExists>;
  /** Unlinks one file or empty directory via `unlinkat` on its pinned parent. */
  readonly removePath: (
    root: string,
    relPath: string,
  ) => Effect.Effect<Removal, SymlinkRefused | HostFsError>;
  /** Recursively removes `path` via pinned handles, unlinking inner symlinks and refusing a symlink at `path` itself. */
  readonly removeTree: (path: string) => Effect.Effect<void, SymlinkRefused | HostFsError>;
  /**
   * Recursively removes `relPath` under `root` via pinned `O_NOFOLLOW` handles, refusing symlinks at
   * any component; `kept` when a concurrent writer refilled it before its own `rmdir`.
   */
  readonly removeTreeAt: (
    root: string,
    relPath: string,
  ) => Effect.Effect<Removal, SymlinkRefused | HostFsError>;
  readonly readCgroupMetrics: (cgroupPath: string) => Effect.Effect<CgroupMetrics, CgroupNotFound>;
}
