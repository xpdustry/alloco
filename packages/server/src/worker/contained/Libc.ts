/**
 * Linux syscalls via Node 26 `node:ffi` on glibc (`mknodat`, `renameat2`, `pipe2`, `ioctl`,
 * `syncfs`).
 * Reads `__errno_location()` immediately after each call before any other JS runs.
 */
import * as NodeFS from "node:fs";
import * as NodeProcess from "node:process";

import { O_CLOEXEC } from "./Modes.ts";

const SIGNATURES = {
  mknodat: { arguments: ["int32", "string", "uint32", "uint64"], return: "int32" },
  renameat2: { arguments: ["int32", "string", "int32", "string", "uint32"], return: "int32" },
  pipe2: { arguments: ["buffer", "int32"], return: "int32" },
  ioctl: { arguments: ["int32", "uint64", "buffer"], return: "int32" },
  syncfs: { arguments: ["int32"], return: "int32" },
  __errno_location: { arguments: [], return: "pointer" },
} as const;

export const RENAME_NOREPLACE = 1;
export const RENAME_EXCHANGE = 2;

export interface Libc {
  readonly mkfifoAt: (dirfd: number, name: string, mode: number) => number;
  readonly renameAt: (
    fromDir: number,
    fromName: string,
    toDir: number,
    toName: string,
    flags: number,
  ) => number;
  readonly pipe: () => readonly [number, number] | number;
  readonly ioctl: (fd: number, request: bigint, arg: Buffer) => string;
  /** Flushes the filesystem holding `fd`; `0` or the errno. `fd` must not be `O_PATH` (`EBADF`). */
  readonly syncfs: (fd: number) => number;
}

let loaded: Libc | undefined;

// Load lazily so jobs that do not need `node:ffi` never trigger its experimental warning.
export const libc = (): Libc => {
  if (loaded !== undefined) return loaded;
  const ffi = NodeProcess.getBuiltinModule("node:ffi");
  const { functions } = ffi.dlopen("libc.so.6", SIGNATURES);
  const errno = () => ffi.getInt32(functions.__errno_location());
  loaded = {
    mkfifoAt: (dirfd, name, mode) =>
      functions.mknodat(dirfd, name, NodeFS.constants.S_IFIFO | mode, 0n) === -1 ? errno() : 0,
    renameAt: (fromDir, fromName, toDir, toName, flags) =>
      functions.renameat2(fromDir, fromName, toDir, toName, flags) === -1 ? errno() : 0,
    pipe: () => {
      const fds = Buffer.alloc(8);
      if (functions.pipe2(fds, O_CLOEXEC) === -1) return errno();
      return [fds.readInt32LE(0), fds.readInt32LE(4)];
    },
    ioctl: (fd, request, arg) =>
      functions.ioctl(fd, request, arg) === -1 ? String(errno()) : "ok",
    syncfs: (fd) => (functions.syncfs(fd) === -1 ? errno() : 0),
  };
  return loaded;
};
