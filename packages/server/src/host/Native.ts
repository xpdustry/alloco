import * as NodeFS from "node:fs";

import * as Brand from "effect/Brand";
import * as Effect from "effect/Effect";

/*
 * Linux syscalls via Node 26 `node:ffi` on glibc. `node:ffi` silently ignores misspelled
 * signature keys and exposes no errno helper, so `load` self-tests `flock(-1)` and every wrapper
 * reads `__errno_location()` immediately after its call. The ioctl/quotactl numbers below match
 * both x86_64 and arm64; `open(2)` flags come from `node:fs`.
 */

export const LOCK_EX = 2;
export const LOCK_NB = 4;
const LOCK_UN = 8;

/** Branded fd opened with `O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC` so `*At` calls and quota ioctls operate on a verified directory inode. */
export type DirFd = number & Brand.Brand<"DirFd">;
const DirFd = Brand.nominal<DirFd>();

export const AT_FDCWD: DirFd = DirFd(-100);
export const ENOENT = 2;
export const EEXIST = 17;
export const ENOTDIR = 20;
export const ELOOP = 40;
export const ENOTEMPTY = 39;
export const AT_REMOVEDIR = 0x2_00;

const O_CLOEXEC = 0o200_0000;
const DIR_OPEN_FLAGS =
  NodeFS.constants.O_RDONLY |
  NodeFS.constants.O_DIRECTORY |
  NodeFS.constants.O_NOFOLLOW |
  O_CLOEXEC;
const CREATE_FILE_FLAGS =
  NodeFS.constants.O_WRONLY |
  NodeFS.constants.O_CREAT |
  NodeFS.constants.O_EXCL |
  NodeFS.constants.O_NOFOLLOW |
  O_CLOEXEC;
// `O_NONBLOCK` prevents a FIFO swapped in after `lstat` from hanging `openat`.
const READ_FILE_FLAGS =
  NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK | O_CLOEXEC;

const FS_IOC_FSGETXATTR = 0x80_1c_58_1fn;
const FS_IOC_FSSETXATTR = 0x40_1c_58_20n;
const FS_XFLAG_PROJINHERIT = 0x2_00;
const FSXATTR_BYTES = 28;
const FSXATTR_XFLAGS = 0;
const FSXATTR_PROJID = 12;

/** Preserves every existing `fsx_xflags` bit (including `FS_XFLAG_HASATTR` 0x80000000) as uint32. */
export const withProjectInherit = (xflags: number): number => (xflags | FS_XFLAG_PROJINHERIT) >>> 0;

export const writeProjectAttr = (attr: Buffer, projectId: number): void => {
  attr.writeUInt32LE(withProjectInherit(attr.readUInt32LE(FSXATTR_XFLAGS)), FSXATTR_XFLAGS);
  attr.writeUInt32LE(projectId >>> 0, FSXATTR_PROJID);
};

export interface ProjectAttr {
  readonly projectId: number;
  readonly inherit: boolean;
}

export const readProjectAttr = (attr: Buffer): ProjectAttr => ({
  projectId: attr.readUInt32LE(FSXATTR_PROJID),
  inherit: (attr.readUInt32LE(FSXATTR_XFLAGS) & FS_XFLAG_PROJINHERIT) !== 0,
});

const SYS_QUOTACTL_FD = 443n;
const Q_GETQUOTA = 0x80_00_07;
const Q_SETQUOTA = 0x80_00_08;
const PRJQUOTA = 2;
// `struct if_dqblk`: limits are in 1 KiB blocks (`QIF_DQBLKSIZE`); `dqb_curspace` is in bytes.
const DQBLK_BYTES = 72;
const QIF_DQBLKSIZE = 1024;
const QIF_BLIMITS = 1;
const QIF_ILIMITS = 4;

const ERRNO_NAMES: Readonly<Record<number, string>> = {
  1: "EPERM",
  2: "ENOENT",
  3: "ESRCH",
  9: "EBADF",
  11: "EWOULDBLOCK",
  13: "EACCES",
  16: "EBUSY",
  17: "EEXIST",
  18: "EXDEV",
  20: "ENOTDIR",
  21: "EISDIR",
  22: "EINVAL",
  25: "ENOTTY",
  28: "ENOSPC",
  30: "EROFS",
  38: "ENOSYS",
  39: "ENOTEMPTY",
  40: "ELOOP",
  95: "EOPNOTSUPP",
  122: "EDQUOT",
};

export const errnoName = (errno: number) => ERRNO_NAMES[errno] ?? `errno ${errno}`;

export interface Failed {
  readonly errno: number;
}

export type Outcome<A> =
  | { readonly ok: true; readonly value: A }
  | ({ readonly ok: false } & Failed);

export interface QuotaUsage {
  readonly bytesUsed: number;
  readonly bytesCap: number;
  readonly inodesUsed: number;
  readonly inodesCap: number;
}

export interface Libc {
  readonly flock: (fd: number, operation: number) => Outcome<void>;
  /** Opens a directory relative to `dirfd` (`AT_FDCWD` for absolute) without following symlinks. */
  readonly openDirAt: (dirfd: DirFd, name: string) => Outcome<DirFd>;
  readonly mkdirAt: (dirfd: DirFd, name: string, mode: number) => Outcome<void>;
  /** Opens with `O_CREAT | O_EXCL | O_NOFOLLOW`; fails on any existing entry including symlinks. */
  readonly createFileAt: (dirfd: DirFd, name: string, mode: number) => Outcome<number>;
  readonly openFileAt: (dirfd: DirFd, name: string) => Outcome<number>;
  readonly renameAt: (fromDir: DirFd, from: string, toDir: DirFd, to: string) => Outcome<void>;
  /** Hard-links `from` to `to` without following symlinks; returns `EEXIST` if `to` exists. */
  readonly linkAt: (fromDir: DirFd, from: string, toDir: DirFd, to: string) => Outcome<void>;
  /** Removes an empty directory with `AT_REMOVEDIR` or unlinks any other entry with `0`. */
  readonly unlinkAt: (dirfd: DirFd, name: string, flags: number) => Outcome<void>;
  readonly close: (fd: number) => Outcome<void>;
  /** Sets `fsx_projid` and `FS_XFLAG_PROJINHERIT`, preserving all other `fsx_xflags` bits. */
  readonly assignProject: (dir: DirFd, projectId: number) => Outcome<void>;
  readonly getProjectAttr: (dir: DirFd) => Outcome<ProjectAttr>;
  readonly setProjectQuota: (
    dir: DirFd,
    projectId: number,
    limits: { readonly bytesCap: number; readonly inodesCap: number },
  ) => Outcome<void>;
  readonly getProjectQuota: (dir: DirFd, projectId: number) => Outcome<QuotaUsage>;
}

const SIGNATURES = {
  flock: { arguments: ["int32", "int32"], return: "int32" },
  openat: { arguments: ["int32", "string", "int32", "uint32"], return: "int32" },
  mkdirat: { arguments: ["int32", "string", "uint32"], return: "int32" },
  renameat: { arguments: ["int32", "string", "int32", "string"], return: "int32" },
  linkat: { arguments: ["int32", "string", "int32", "string", "int32"], return: "int32" },
  unlinkat: { arguments: ["int32", "string", "int32"], return: "int32" },
  close: { arguments: ["int32"], return: "int32" },
  ioctl: { arguments: ["int32", "uint64", "buffer"], return: "int32" },
  syscall: { arguments: ["int64", "int64", "int64", "int64", "buffer"], return: "int64" },
  __errno_location: { arguments: [], return: "pointer" },
} as const;

const bind = (ffi: typeof import("node:ffi")): Libc => {
  const { functions: libc } = ffi.dlopen("libc.so.6", SIGNATURES);
  const errno = () => ffi.getInt32(libc.__errno_location());
  const checked = <A>(result: number | bigint, value: () => A): Outcome<A> =>
    result === -1 || result === -1n ? { ok: false, errno: errno() } : { ok: true, value: value() };
  const quotactl = (fd: number, command: number, projectId: number, block: Buffer) =>
    libc.syscall(
      SYS_QUOTACTL_FD,
      BigInt(fd),
      BigInt(command * 256 + PRJQUOTA),
      BigInt(projectId),
      block,
    );

  return {
    flock: (fd, operation) => checked(libc.flock(fd, operation), () => undefined),
    openDirAt: (dirfd, name) => {
      const fd = libc.openat(dirfd, name, DIR_OPEN_FLAGS, 0);
      return checked(fd, () => DirFd(fd));
    },
    mkdirAt: (dirfd, name, mode) => checked(libc.mkdirat(dirfd, name, mode), () => undefined),
    createFileAt: (dirfd, name, mode) => {
      const fd = libc.openat(dirfd, name, CREATE_FILE_FLAGS, mode);
      return checked(fd, () => fd);
    },
    openFileAt: (dirfd, name) => {
      const fd = libc.openat(dirfd, name, READ_FILE_FLAGS, 0);
      return checked(fd, () => fd);
    },
    renameAt: (fromDir, from, toDir, to) =>
      checked(libc.renameat(fromDir, from, toDir, to), () => undefined),
    linkAt: (fromDir, from, toDir, to) =>
      checked(libc.linkat(fromDir, from, toDir, to, 0), () => undefined),
    unlinkAt: (dirfd, name, flags) => checked(libc.unlinkat(dirfd, name, flags), () => undefined),
    close: (fd) => checked(libc.close(fd), () => undefined),
    assignProject: (fd, projectId) => {
      const attr = Buffer.alloc(FSXATTR_BYTES);
      const got = libc.ioctl(fd, FS_IOC_FSGETXATTR, attr);
      if (got === -1) return { ok: false, errno: errno() };
      writeProjectAttr(attr, projectId);
      return checked(libc.ioctl(fd, FS_IOC_FSSETXATTR, attr), () => undefined);
    },
    getProjectAttr: (fd) => {
      const attr = Buffer.alloc(FSXATTR_BYTES);
      return checked(libc.ioctl(fd, FS_IOC_FSGETXATTR, attr), () => readProjectAttr(attr));
    },
    setProjectQuota: (fd, projectId, limits) => {
      const block = Buffer.alloc(DQBLK_BYTES);
      block.writeBigUInt64LE(BigInt(Math.ceil(limits.bytesCap / QIF_DQBLKSIZE)), 0);
      block.writeBigUInt64LE(BigInt(limits.inodesCap), 24);
      block.writeUInt32LE(QIF_BLIMITS | QIF_ILIMITS, 64);
      return checked(quotactl(fd, Q_SETQUOTA, projectId, block), () => undefined);
    },
    getProjectQuota: (fd, projectId) => {
      const block = Buffer.alloc(DQBLK_BYTES);
      return checked(quotactl(fd, Q_GETQUOTA, projectId, block), () => ({
        bytesCap: Number(block.readBigUInt64LE(0)) * QIF_DQBLKSIZE,
        bytesUsed: Number(block.readBigUInt64LE(16)),
        inodesCap: Number(block.readBigUInt64LE(24)),
        inodesUsed: Number(block.readBigUInt64LE(40)),
      }));
    },
  };
};

/** Loads glibc bindings and self-tests `flock(-1, LOCK_UN)` for `EBADF`. */
export const load: Effect.Effect<Libc, string> = Effect.tryPromise({
  try: () => import("node:ffi"),
  catch: (cause) => `node:ffi is unavailable: ${String(cause)}`,
}).pipe(
  Effect.flatMap((ffi) =>
    Effect.try({ try: () => bind(ffi), catch: (cause) => `libc did not load: ${String(cause)}` }),
  ),
  Effect.filterOrFail(
    (libc) => {
      const probe = libc.flock(-1, LOCK_UN);
      return !probe.ok && probe.errno === 9;
    },
    () => "the libc binding failed its self-test: flock(-1) did not set EBADF",
  ),
);
