/**
 * Paths below a directory that a server can write to. Each folder is opened without following a
 * symlink, from the one before it, so nothing swapped in meanwhile leads out of the root. The last
 * name is then used through `/proc/self/fd`, which reaches the open folder wherever it is now.
 */
import * as NodeFS from "node:fs";

import type { FileMode } from "@alloco/contract";

import { HostFsError, SymlinkRefused } from "./HostErrors.ts";
import { codeOf } from "./Native.ts";
import type { HostGid, HostUid } from "./Ownership.ts";

const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = NodeFS.constants;
export const O_CLOEXEC = 0x8_00_00;
export const DIRECTORY = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;

export const NOT_A_DIRECTORY = "not a directory";

export interface Ownership {
  readonly mode: FileMode.FileMode | FileMode.DirectoryMode;
  readonly uid?: HostUid;
  readonly gid?: HostGid;
}

export interface Pin {
  readonly rootPath: string;
  readonly root: number;
  /** The deepest folder that exists, open, and its path. */
  dir: number;
  path: string;
  readonly missing: Array<string>;
  readonly created: Array<string>;
}

export const join = (base: string, name: string) =>
  base.endsWith("/") ? `${base}${name}` : `${base}/${name}`;

export const at = (dir: number, name: string) => `/proc/self/fd/${dir}/${name}`;

const refused = (path: string, detail: string) =>
  HostFsError.make({ operation: "verify path", path, detail });

/** The names in `relPath`. Throws when it is absolute, has `..`, or has a NUL, which ends a path in libc. */
export const segmentsOf = (root: string, relPath: string) => {
  const path = join(root, relPath);
  if (path.includes("\0")) throw refused(path.replaceAll("\0", "\\0"), "holds a NUL byte");
  const segments = relPath.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (relPath.startsWith("/") || segments.includes("..")) throw refused(path, "escapes its root");
  return segments;
};

export const parentOf = (root: string, relPath: string) => {
  const segments = segmentsOf(root, relPath);
  const name = segments.pop();
  if (name === undefined) throw refused(root, "The path does not have a file name.");
  return { segments, name };
};

export const lstat = (path: string) => NodeFS.lstatSync(path, { throwIfNoEntry: false });

/** `undefined` when nothing is there. `shown` names it in errors. */
const openDirectory = (path: string, root: string, shown: string): number | undefined => {
  try {
    return NodeFS.openSync(path, DIRECTORY);
  } catch (cause) {
    const code = codeOf(cause);
    if (code === "ENOENT") return undefined;
    // Linux answers ENOTDIR, not ELOOP, when O_DIRECTORY meets a symlink.
    if (code !== "ENOTDIR" && code !== "ELOOP") throw cause;
    if (lstat(path)?.isSymbolicLink() === true) throw SymlinkRefused.make({ root, path: shown });
    throw refused(shown, NOT_A_DIRECTORY);
  }
};

/** Owner before mode: `fchown` can clear the setgid bit. */
export const own = (fd: number, { uid, gid, mode }: Ownership) => {
  if (uid !== undefined || gid !== undefined) NodeFS.fchownSync(fd, uid ?? -1, gid ?? -1);
  NodeFS.fchmodSync(fd, mode);
};

export const unpin = ({ dir, root }: Pick<Pin, "dir" | "root">) => {
  if (dir !== root) NodeFS.closeSync(dir);
  NodeFS.closeSync(root);
};

const makeDirectory = (pin: Pin, name: string, path: string, make: Ownership) => {
  try {
    NodeFS.mkdirSync(at(pin.dir, name), make.mode);
    pin.created.push(path);
  } catch (cause) {
    if (codeOf(cause) !== "EEXIST") throw cause;
  }
};

/** Opens the folders `segments` name, making those that are missing as `make`. Close it with `unpin`. */
export const pin = (
  rootPath: string,
  segments: ReadonlyArray<string>,
  make?: Ownership,
): Pin | undefined => {
  const root = openDirectory(rootPath, rootPath, rootPath);
  if (root === undefined) return undefined;
  const found: Pin = { rootPath, root, dir: root, path: rootPath, missing: [], created: [] };
  try {
    for (const [index, name] of segments.entries()) {
      const path = join(found.path, name);
      let child = openDirectory(at(found.dir, name), rootPath, path);
      if (child === undefined && make !== undefined) {
        makeDirectory(found, name, path, make);
        child = openDirectory(at(found.dir, name), rootPath, path);
      }
      if (child === undefined) {
        let gone = found.path;
        for (const rest of segments.slice(index)) found.missing.push((gone = join(gone, rest)));
        break;
      }
      if (found.dir !== root) NodeFS.closeSync(found.dir);
      found.dir = child;
      found.path = path;
      if (make !== undefined && found.created.at(-1) === path) own(child, make);
    }
    return found;
  } catch (cause) {
    unpin(found);
    throw cause;
  }
};
