/** The system calls `node:fs` does not have. */
import * as BunFFI from "bun:ffi";
import * as NodeUtil from "node:util";

import { O_CLOEXEC } from "./FileModeBits.ts";

const SIGNATURES = {
  mkfifo: { args: ["cstring", "u32"], returns: "i32" },
  renameat2: { args: ["i32", "cstring", "i32", "cstring", "u32"], returns: "i32" },
  pipe2: { args: ["buffer", "i32"], returns: "i32" },
  ioctl: { args: ["i32", "u64", "u64"], returns: "i32" },
  syscall: { args: ["i64", "i32", "cstring", "buffer", "u64"], returns: "i64" },
  __errno_location: { args: [], returns: "ptr" },
} as const;

/** The paths given are absolute, so the directory descriptor is not read. */
const NO_DIRECTORY = -1;
/** `keep` fails with `EEXIST` when the target exists. `swap` trades the two places. */
const RENAME = { keep: 1, swap: 2 } as const;
export type Taken = keyof typeof RENAME;

const load = () => BunFFI.dlopen("libc.so.6", SIGNATURES).symbols;
let loaded: ReturnType<typeof load> | undefined;
const libc = () => (loaded ??= load());

const succeed = (syscall: string, returned: number) => {
  if (returned !== -1) return;
  const location = libc().__errno_location();
  if (location === null) throw new Error("__errno_location returned null");
  const errno = -BunFFI.read.i32(location);
  const code = NodeUtil.getSystemErrorName(errno);
  throw Object.assign(new Error(`${syscall}: ${code}`), { code, errno, syscall });
};

const checked = (path: string) => {
  if (path.includes("\0")) throw new Error("a path holds a NUL byte");
  return path;
};

export const mkfifo = (path: string, mode: number) =>
  succeed("mkfifo", libc().mkfifo(checked(path), mode));

export const rename = (from: string, to: string, taken: Taken) =>
  succeed(
    "rename",
    libc().renameat2(NO_DIRECTORY, checked(from), NO_DIRECTORY, checked(to), RENAME[taken]),
  );

const SYS_OPENAT2 = 437n;
const RESOLVE_IN_ROOT = 0x10n;

/** Opens `path` as a process whose root is `root` would: no symlink or `..` leads out of it. */
export const openInRoot = (root: number, path: string, flags: number): number => {
  // `struct open_how { u64 flags, mode, resolve; }`
  const how = Buffer.alloc(24);
  how.writeBigUInt64LE(BigInt(flags | O_CLOEXEC), 0);
  how.writeBigUInt64LE(RESOLVE_IN_ROOT, 16);
  const size = BigInt(how.length);
  const fd = Number(libc().syscall(SYS_OPENAT2, root, checked(path), how, size));
  succeed("openat2", fd);
  return fd;
};

export const pipe = (): readonly [number, number] => {
  const fds = Buffer.alloc(8);
  succeed("pipe", libc().pipe2(fds, O_CLOEXEC));
  return [fds.readInt32LE(0), fds.readInt32LE(4)];
};

/** `arg` is a number for the requests that take one, or a buffer. */
export const ioctl = (fd: number, request: bigint, arg: Buffer | number) =>
  succeed(
    "ioctl",
    libc().ioctl(fd, request, BigInt(typeof arg === "number" ? arg : BunFFI.ptr(arg))),
  );
