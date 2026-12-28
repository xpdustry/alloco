import * as BunFFI from "bun:ffi";
import * as NodeFS from "node:fs";

import { O_CLOEXEC } from "./FileModeBits.ts";

const SIGNATURES = {
  mknodat: { args: ["i32", "cstring", "u32", "u64"], returns: "i32" },
  renameat2: { args: ["i32", "cstring", "i32", "cstring", "u32"], returns: "i32" },
  pipe2: { args: ["buffer", "i32"], returns: "i32" },
  ioctl: { args: ["i32", "u64", "buffer"], returns: "i32" },
  syncfs: { args: ["i32"], returns: "i32" },
} as const;

export const EINVAL = 22;
export const RENAME_NOREPLACE = 1;
export const RENAME_EXCHANGE = 2;

let errnoPtr: BunFFI.Pointer | bigint | undefined;
const readErrno = (): number => {
  if (errnoPtr === undefined) {
    const { symbols } = BunFFI.dlopen("libc.so.6", {
      __errno_location: { args: [], returns: "ptr" },
    });
    const ptr = symbols.__errno_location();
    if (ptr === null) throw new Error("__errno_location returned null");
    errnoPtr = ptr;
  }
  return BunFFI.read.i32(errnoPtr);
};

export const openLibc = <S extends Record<string, BunFFI.FFIFunction>>(signatures: S) => {
  readErrno();
  const { symbols } = BunFFI.dlopen("libc.so.6", signatures);
  return { symbols, readErrno };
};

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
  const { symbols, readErrno } = openLibc(SIGNATURES);
  const status = (result: number) => (result === -1 ? readErrno() : 0);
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
      if (symbols.pipe2(fds, O_CLOEXEC) === -1) return readErrno();
      return [fds.readInt32LE(0), fds.readInt32LE(4)];
    },
    ioctl: (fd, request, arg) =>
      symbols.ioctl(fd, request, arg) === -1 ? String(readErrno()) : "ok",
    syncfs: (fd) => status(symbols.syncfs(fd)),
  };
  return loaded;
};
