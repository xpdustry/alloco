/** The few libc calls that `node:fs` does not have. Each throws an error with an errno `code`. */
import * as BunFFI from "bun:ffi";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import * as Effect from "effect/Effect";

const LOCK_EX_NB = 2 | 4;
const FIFO_MODE = 0o600;
const F_SETPIPE_SZ = 1031;
const PIPE_BYTES = 1024 * 1024;

const FS_IOC_FSGETXATTR = 0x80_1c_58_1fn;
const FS_IOC_FSSETXATTR = 0x40_1c_58_20n;
const FS_XFLAG_PROJINHERIT = 0x2_00;
const FSXATTR_BYTES = 28;
const FSXATTR_XFLAGS = 0;
const FSXATTR_PROJID = 12;

/** `_IOW(0x94, 13, struct file_clone_range)` from `linux/fs.h`. */
const FICLONERANGE = 0x40_20_94_0dn;
/** `__O_TMPFILE` from `asm-generic/fcntl.h`; `open(2)` wants `O_DIRECTORY` with it. */
const O_TMPFILE = 0o20_000_000 | NodeFS.constants.O_DIRECTORY;

const SYS_QUOTACTL_FD = 443n;
const Q_GETQUOTA = 0x80_00_07;
const Q_SETQUOTA = 0x80_00_08;
const PRJQUOTA = 2;
// `struct if_dqblk`: limits are in 1 KiB blocks; `dqb_curspace` is in bytes.
const DQBLK_BYTES = 72;
const DQBLK_SIZE = 1024;
const QIF_LIMITS = 1 | 4;

const SIGNATURES = {
  flock: { args: ["i32", "i32"], returns: "i32" },
  ioctl: { args: ["i32", "u64", "buffer"], returns: "i32" },
  syscall: { args: ["i64", "i64", "i64", "i64", "buffer"], returns: "i64" },
  mkfifo: { args: ["cstring", "u32"], returns: "i32" },
  fcntl: { args: ["i32", "i32", "i32"], returns: "i32" },
  __errno_location: { args: [], returns: "ptr" },
} as const;

const open = () => BunFFI.dlopen("libc.so.6", SIGNATURES).symbols;
let loaded: ReturnType<typeof open> | undefined;

export const errnoName = (errno: number) =>
  Object.entries(NodeOS.constants.errno).find(([, value]) => value === errno)?.[0] ??
  `errno ${errno}`;

const errnoOf = (cause: unknown) =>
  cause instanceof Error && "errno" in cause && typeof cause.errno === "number"
    ? Math.abs(cause.errno)
    : 0;

/** The errno name of a failed call. Bun calls some `UNKNOWN` and only gives their number. */
export const codeOf = (cause: unknown): string | undefined => {
  const errno = errnoOf(cause);
  if (errno !== 0) return errnoName(errno);
  return cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;
};

const call = (run: (libc: ReturnType<typeof open>) => number | bigint) => {
  loaded ??= open();
  if (Number(run(loaded)) !== -1) return;
  const location = loaded.__errno_location();
  const errno = location === null ? 0 : BunFFI.read.i32(location);
  throw Object.assign(new Error(errnoName(errno)), { errno });
};

/** Fails with `EAGAIN` when another process holds the lock. */
export const lock = (fd: number) => call((libc) => libc.flock(fd, LOCK_EX_NB));

/** Tries a clone between two unnamed files in `directory`, which leave nothing behind. */
export const clonesIn = (directory: string): boolean => {
  const opened: Array<number> = [];
  const unnamed = () => {
    const fd = NodeFS.openSync(directory, NodeFS.constants.O_RDWR | O_TMPFILE, FIFO_MODE);
    opened.push(fd);
    return fd;
  };
  try {
    const from = unnamed();
    const into = unnamed();
    NodeFS.writeSync(from, "x");
    // The source's descriptor, then zeros: from its start to its end, onto the start.
    const range = Buffer.alloc(32);
    range.writeBigInt64LE(BigInt(from), 0);
    call((libc) => libc.ioctl(into, FICLONERANGE, range));
    return true;
  } finally {
    for (const fd of opened) NodeFS.closeSync(fd);
  }
};

export interface ProjectAttr {
  readonly projectId: number;
  readonly inherit: boolean;
}

export interface QuotaUsage {
  readonly bytesUsed: number;
  readonly bytesCap: number;
  readonly inodesUsed: number;
  readonly inodesCap: number;
}

const attributesOf = (fd: number) => {
  const attr = Buffer.alloc(FSXATTR_BYTES);
  call((libc) => libc.ioctl(fd, FS_IOC_FSGETXATTR, attr));
  return attr;
};

export const projectOf = (fd: number): ProjectAttr => {
  const attr = attributesOf(fd);
  return {
    projectId: attr.readUInt32LE(FSXATTR_PROJID),
    inherit: (attr.readUInt32LE(FSXATTR_XFLAGS) & FS_XFLAG_PROJINHERIT) !== 0,
  };
};

/** Unsigned, as XFS sets the highest flag on a directory with extended attributes. */
export const inheriting = (flags: number) => (flags | FS_XFLAG_PROJINHERIT) >>> 0;

/** Files made below the directory inherit the project. The other flags stay. */
export const assignProject = (fd: number, projectId: number) => {
  const attr = attributesOf(fd);
  attr.writeUInt32LE(inheriting(attr.readUInt32LE(FSXATTR_XFLAGS)), FSXATTR_XFLAGS);
  attr.writeUInt32LE(projectId, FSXATTR_PROJID);
  call((libc) => libc.ioctl(fd, FS_IOC_FSSETXATTR, attr));
};

const quotactl = (fd: number, command: number, projectId: number, block: Buffer) =>
  call((libc) =>
    libc.syscall(
      SYS_QUOTACTL_FD,
      BigInt(fd),
      BigInt(command * 256 + PRJQUOTA),
      BigInt(projectId),
      block,
    ),
  );

export const setProjectQuota = (
  fd: number,
  projectId: number,
  limits: { readonly bytesCap: number; readonly inodesCap: number },
) => {
  const block = Buffer.alloc(DQBLK_BYTES);
  block.writeBigUInt64LE(BigInt(Math.ceil(limits.bytesCap / DQBLK_SIZE)), 0);
  block.writeBigUInt64LE(BigInt(limits.inodesCap), 24);
  block.writeUInt32LE(QIF_LIMITS, 64);
  quotactl(fd, Q_SETQUOTA, projectId, block);
};

export const projectQuotaOf = (fd: number, projectId: number): QuotaUsage => {
  const block = Buffer.alloc(DQBLK_BYTES);
  quotactl(fd, Q_GETQUOTA, projectId, block);
  return {
    bytesCap: Number(block.readBigUInt64LE(0)) * DQBLK_SIZE,
    bytesUsed: Number(block.readBigUInt64LE(16)),
    inodesCap: Number(block.readBigUInt64LE(24)),
    inodesUsed: Number(block.readBigUInt64LE(40)),
  };
};

export const AT_FDCWD = -100;

const DIRECTORY =
  NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY | NodeFS.constants.O_NOFOLLOW;
const FIFO = NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK;
// Opening for writing alone fails with `ENXIO` until the shim opens the other end.
const FIFO_FLAGS = {
  read: FIFO | NodeFS.constants.O_RDONLY,
  write: FIFO | NodeFS.constants.O_RDWR,
} as const;

export interface Failed {
  readonly errno: number;
}

type Outcome<A> = { readonly ok: true; readonly value: A } | ({ readonly ok: false } & Failed);

const outcome = <A>(run: () => A): Outcome<A> => {
  try {
    return { ok: true, value: run() };
  } catch (cause) {
    return { ok: false, errno: errnoOf(cause) };
  }
};

const containers = {
  makeFifo: (path: string) =>
    outcome(() => call((libc) => libc.mkfifo(Buffer.from(`${path}\0`), FIFO_MODE))),
  /** Opens without blocking and grows the pipe. */
  openFifo: (path: string, end: keyof typeof FIFO_FLAGS) => {
    const opened = outcome(() => NodeFS.openSync(path, FIFO_FLAGS[end]));
    // A pipe the kernel does not grow still works at its default size.
    if (opened.ok)
      outcome(() => call((libc) => libc.fcntl(opened.value, F_SETPIPE_SZ, PIPE_BYTES)));
    return opened;
  },
  /** Returns how many bytes the pipe took; `0` when it is full. */
  writeFifo: (fd: number, bytes: Uint8Array): Outcome<number> => {
    const written = outcome(() => NodeFS.writeSync(fd, bytes));
    return !written.ok && written.errno === NodeOS.constants.errno.EAGAIN
      ? { ok: true, value: 0 }
      : written;
  },
  setProjectQuota: (...limited: Parameters<typeof setProjectQuota>) =>
    outcome(() => setProjectQuota(...limited)),
  openRoot: (path: string) => outcome(() => NodeFS.openSync(path, DIRECTORY)),
  close: (fd: number) => outcome(() => NodeFS.closeSync(fd)),
};

export type ContainerLibc = typeof containers;

export const loadContainers: Effect.Effect<ContainerLibc, string> = Effect.succeed(containers);
