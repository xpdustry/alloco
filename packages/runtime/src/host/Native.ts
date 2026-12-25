import * as BunFFI from "bun:ffi";
import * as NodeFS from "node:fs";

import * as Brand from "effect/Brand";
import * as Effect from "effect/Effect";

export const LOCK_EX = 2;
export const LOCK_NB = 4;
const LOCK_UN = 8;
const INVALID_PATH = { ok: false, errno: 22 } as const;

/** Branded fd opened with `O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC` so `*At` calls and quota ioctls operate on a verified directory inode. */
export type DirFd = number & Brand.Brand<"DirFd">;
const DirFd = Brand.nominal<DirFd>();

export const AT_FDCWD: DirFd = DirFd(-100);
export const ENOENT = 2;
const EAGAIN = 11;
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

const FIFO_READ_FLAGS =
  NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK | O_CLOEXEC;
// Opening for writing alone fails with `ENXIO` until the shim opens the other end.
const FIFO_WRITE_FLAGS =
  NodeFS.constants.O_RDWR | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK | O_CLOEXEC;
const FIFO_MODE = 0o600;
const F_SETPIPE_SZ = 1031;
const PIPE_BYTES = 1024 * 1024;

const SYS_OPENAT2 = 437n;
const RESOLVE_NO_MAGICLINKS = 0x02n;
const RESOLVE_IN_ROOT = 0x10n;
// `struct open_how`: `flags`, `mode` and `resolve`, each a u64.
const OPEN_HOW_BYTES = 24n;

const MS_RDONLY = 1n;
const MS_NOSUID = 2n;
const MS_NODEV = 4n;
const MS_NOEXEC = 8n;
const MNT_DETACH = 2;
const UMOUNT_NOFOLLOW = 8;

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

/** An open end of a FIFO: a read end, or a write end that also keeps the FIFO from reaching EOF. */
export type FifoFd = number & Brand.Brand<"FifoFd">;
const FifoFd = Brand.nominal<FifoFd>();

export interface ReadOnlyMount {
  readonly type: string;
  readonly source: string;
  readonly target: string;
  /** Filesystem options, which the kernel limits to one page. */
  readonly data: string;
}

export interface ContainerLibc {
  readonly makeFifo: (path: string) => Outcome<void>;
  /** Opens without blocking and grows the pipe to `PIPE_BYTES`. */
  readonly openFifo: (path: string, end: "read" | "write") => Outcome<FifoFd>;
  /** Returns how many bytes the pipe took; `0` when it is full. */
  readonly writeFifo: (fd: FifoFd, bytes: Uint8Array) => Outcome<number>;
  readonly mountReadOnly: (mount: ReadOnlyMount) => Outcome<void>;
  readonly unmount: (target: string) => Outcome<void>;
  readonly removeEmptyDir: (path: string) => Outcome<void>;
  readonly setProjectQuota: Libc["setProjectQuota"];
  readonly openRoot: (path: string) => Outcome<DirFd>;
  /** Opens for reading with every symlink, absolute ones included, resolved inside `root`. */
  readonly openInRoot: (root: DirFd, path: string) => Outcome<number>;
  readonly close: (fd: number) => Outcome<void>;
}

const SIGNATURES = {
  getdents64: { args: ["i32", "buffer", "u64"], returns: "i64" },
  flock: { args: ["i32", "i32"], returns: "i32" },
  openat: { args: ["i32", "cstring", "i32", "u32"], returns: "i32" },
  mkdirat: { args: ["i32", "cstring", "u32"], returns: "i32" },
  renameat: { args: ["i32", "cstring", "i32", "cstring"], returns: "i32" },
  linkat: { args: ["i32", "cstring", "i32", "cstring", "i32"], returns: "i32" },
  unlinkat: { args: ["i32", "cstring", "i32"], returns: "i32" },
  close: { args: ["i32"], returns: "i32" },
  ioctl: { args: ["i32", "u64", "buffer"], returns: "i32" },
  syscall: { args: ["i64", "i64", "i64", "i64", "buffer"], returns: "i64" },
  mkfifo: { args: ["cstring", "u32"], returns: "i32" },
  fcntl: { args: ["i32", "i32", "i32"], returns: "i32" },
  write: { args: ["i32", "buffer", "u64"], returns: "i64" },
  mount: { args: ["cstring", "cstring", "cstring", "u64", "cstring"], returns: "i32" },
  umount2: { args: ["cstring", "i32"], returns: "i32" },
  __errno_location: { args: [], returns: "ptr" },
} as const;

const OPENAT2_SIGNATURE = {
  syscall: { args: ["i64", "i64", "cstring", "buffer", "u64"], returns: "i64" },
} as const;

const open = () => {
  const { symbols: libc } = BunFFI.dlopen("libc.so.6", SIGNATURES);
  const errno = libc.__errno_location();
  if (errno === null) throw new Error("__errno_location returned null");
  const { symbols } = BunFFI.dlopen("libc.so.6", OPENAT2_SIGNATURE);
  return { libc, openat2: symbols.syscall, errno };
};

let loaded: ReturnType<typeof open> | undefined;
const bindings = () => (loaded ??= open());

export const getdents = (fd: number, block: Buffer): Outcome<number> => {
  const { libc, errno } = bindings();
  const bytes = libc.getdents64(fd, block, BigInt(block.length));
  return bytes === -1n
    ? { ok: false, errno: BunFFI.read.i32(errno) }
    : { ok: true, value: Number(bytes) };
};

const checked = <A>(result: number | bigint, value: () => A): Outcome<A> =>
  result === -1 || result === -1n
    ? { ok: false, errno: BunFFI.read.i32(bindings().errno) }
    : { ok: true, value: value() };

/** Reads through any descriptor of the directory, such as one a walk holds. */
export const projectAttrOf = (fd: number): Outcome<ProjectAttr> => {
  const attr = Buffer.alloc(FSXATTR_BYTES);
  return checked(bindings().libc.ioctl(fd, FS_IOC_FSGETXATTR, attr), () => readProjectAttr(attr));
};

const quotactl = (fd: number, command: number, projectId: number, block: Buffer) =>
  bindings().libc.syscall(
    SYS_QUOTACTL_FD,
    BigInt(fd),
    BigInt(command * 256 + PRJQUOTA),
    BigInt(projectId),
    block,
  );

const setProjectQuota: Libc["setProjectQuota"] = (fd, projectId, limits) => {
  const block = Buffer.alloc(DQBLK_BYTES);
  block.writeBigUInt64LE(BigInt(Math.ceil(limits.bytesCap / QIF_DQBLKSIZE)), 0);
  block.writeBigUInt64LE(BigInt(limits.inodesCap), 24);
  block.writeUInt32LE(QIF_BLIMITS | QIF_ILIMITS, 64);
  return checked(quotactl(fd, Q_SETQUOTA, projectId, block), () => undefined);
};

const bindContainers = (): ContainerLibc => {
  const { libc, openat2 } = bindings();
  const close = (fd: number) => checked(libc.close(fd), () => undefined);
  return {
    makeFifo: (path) =>
      path.includes("\0") ? INVALID_PATH : checked(libc.mkfifo(path, FIFO_MODE), () => undefined),
    openFifo: (path, end) => {
      if (path.includes("\0")) return INVALID_PATH;
      const flags = end === "read" ? FIFO_READ_FLAGS : FIFO_WRITE_FLAGS;
      const fd = libc.openat(AT_FDCWD, path, flags, 0);
      const opened = checked(fd, () => FifoFd(fd));
      // A pipe the kernel does not grow still works at its default size.
      if (opened.ok && end === "read") libc.fcntl(fd, F_SETPIPE_SZ, PIPE_BYTES);
      return opened;
    },
    writeFifo: (fd, bytes) => {
      if (bytes.length === 0) return { ok: true, value: 0 };
      const written = libc.write(fd, bytes, BigInt(bytes.length));
      const outcome = checked(written, () => Number(written));
      return !outcome.ok && outcome.errno === EAGAIN ? { ok: true, value: 0 } : outcome;
    },
    mountReadOnly: ({ type, source, target, data }) =>
      [type, source, target, data].some((text) => text.includes("\0"))
        ? INVALID_PATH
        : checked(
            libc.mount(source, target, type, MS_RDONLY | MS_NOSUID | MS_NODEV | MS_NOEXEC, data),
            () => undefined,
          ),
    unmount: (target) =>
      target.includes("\0")
        ? INVALID_PATH
        : checked(libc.umount2(target, MNT_DETACH | UMOUNT_NOFOLLOW), () => undefined),
    removeEmptyDir: (path) =>
      path.includes("\0")
        ? INVALID_PATH
        : checked(libc.unlinkat(AT_FDCWD, path, AT_REMOVEDIR), () => undefined),
    setProjectQuota,
    openRoot: (path) => {
      if (path.includes("\0")) return INVALID_PATH;
      const fd = libc.openat(AT_FDCWD, path, DIR_OPEN_FLAGS, 0);
      return checked(fd, () => DirFd(fd));
    },
    openInRoot: (root, path) => {
      if (path.includes("\0")) return INVALID_PATH;
      const how = new BigUint64Array([
        BigInt(NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK | O_CLOEXEC),
        0n,
        RESOLVE_IN_ROOT | RESOLVE_NO_MAGICLINKS,
      ]);
      const fd = openat2(SYS_OPENAT2, BigInt(root), path, how, OPEN_HOW_BYTES);
      return checked(fd, () => Number(fd));
    },
    close,
  };
};

const bind = (): Libc => {
  const { libc, errno } = bindings();
  return {
    flock: (fd, operation) => checked(libc.flock(fd, operation), () => undefined),
    openDirAt: (dirfd, name) => {
      if (name.includes("\0")) return INVALID_PATH;
      const fd = libc.openat(dirfd, name, DIR_OPEN_FLAGS, 0);
      return checked(fd, () => DirFd(fd));
    },
    mkdirAt: (dirfd, name, mode) =>
      name.includes("\0")
        ? INVALID_PATH
        : checked(libc.mkdirat(dirfd, name, mode), () => undefined),
    createFileAt: (dirfd, name, mode) => {
      if (name.includes("\0")) return INVALID_PATH;
      const fd = libc.openat(dirfd, name, CREATE_FILE_FLAGS, mode);
      return checked(fd, () => fd);
    },
    openFileAt: (dirfd, name) => {
      if (name.includes("\0")) return INVALID_PATH;
      const fd = libc.openat(dirfd, name, READ_FILE_FLAGS, 0);
      return checked(fd, () => fd);
    },
    renameAt: (fromDir, from, toDir, to) =>
      from.includes("\0") || to.includes("\0")
        ? INVALID_PATH
        : checked(libc.renameat(fromDir, from, toDir, to), () => undefined),
    linkAt: (fromDir, from, toDir, to) =>
      from.includes("\0") || to.includes("\0")
        ? INVALID_PATH
        : checked(libc.linkat(fromDir, from, toDir, to, 0), () => undefined),
    unlinkAt: (dirfd, name, flags) =>
      name.includes("\0")
        ? INVALID_PATH
        : checked(libc.unlinkat(dirfd, name, flags), () => undefined),
    close: (fd) => checked(libc.close(fd), () => undefined),
    assignProject: (fd, projectId) => {
      const attr = Buffer.alloc(FSXATTR_BYTES);
      const got = libc.ioctl(fd, FS_IOC_FSGETXATTR, attr);
      if (got === -1) return { ok: false, errno: BunFFI.read.i32(errno) };
      writeProjectAttr(attr, projectId);
      return checked(libc.ioctl(fd, FS_IOC_FSSETXATTR, attr), () => undefined);
    },
    getProjectAttr: projectAttrOf,
    setProjectQuota,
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

export const load: Effect.Effect<Libc, string> = Effect.try({
  try: bind,
  catch: (cause) => `libc did not load: ${String(cause)}`,
}).pipe(
  Effect.filterOrFail(
    (libc) => {
      const probe = libc.flock(-1, LOCK_UN);
      return !probe.ok && probe.errno === 9;
    },
    () => "the libc binding failed its self-test: flock(-1) did not set EBADF",
  ),
);

export const loadContainers: Effect.Effect<ContainerLibc, string> = Effect.try({
  try: bindContainers,
  catch: (cause) => `libc did not load: ${String(cause)}`,
});
