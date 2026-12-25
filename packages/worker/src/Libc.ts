import * as BunFFI from "bun:ffi";
import * as NodeFS from "node:fs";

import { O_CLOEXEC } from "./FileModeBits.ts";

const SIGNATURES = {
  mknodat: { args: ["i32", "cstring", "u32", "u64"], returns: "i32" },
  renameat2: { args: ["i32", "cstring", "i32", "cstring", "u32"], returns: "i32" },
  pipe2: { args: ["buffer", "i32"], returns: "i32" },
  ioctl: { args: ["i32", "u64", "buffer"], returns: "i32" },
  syncfs: { args: ["i32"], returns: "i32" },
  __errno_location: { args: [], returns: "ptr" },
} as const;

const EINVAL = 22;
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
  /** Linux rejects syncfs on O_PATH descriptors with EBADF. */
  readonly syncfs: (fd: number) => number;
}

let loaded: Libc | undefined;

export const libc = (): Libc => {
  if (loaded !== undefined) return loaded;
  const { symbols } = BunFFI.dlopen("libc.so.6", SIGNATURES);
  const errno = symbols.__errno_location();
  if (errno === null) throw new Error("__errno_location returned null");
  const status = (result: number) => (result === -1 ? BunFFI.read.i32(errno) : 0);
  loaded = {
    mkfifoAt: (dirfd, name, mode) =>
      name.includes("\0")
        ? EINVAL
        : status(symbols.mknodat(dirfd, name, NodeFS.constants.S_IFIFO | mode, 0n)),
    renameAt: (fromDir, fromName, toDir, toName, flags) =>
      fromName.includes("\0") || toName.includes("\0")
        ? EINVAL
        : status(symbols.renameat2(fromDir, fromName, toDir, toName, flags)),
    pipe: () => {
      const fds = Buffer.alloc(8);
      if (symbols.pipe2(fds, O_CLOEXEC) === -1) return BunFFI.read.i32(errno);
      return [fds.readInt32LE(0), fds.readInt32LE(4)];
    },
    ioctl: (fd, request, arg) =>
      symbols.ioctl(fd, request, arg) === -1 ? String(BunFFI.read.i32(errno)) : "ok",
    syncfs: (fd) => status(symbols.syncfs(fd)),
  };
  return loaded;
};
