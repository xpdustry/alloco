/**
 * Reads and writes directory trees through pinned `O_PATH | O_DIRECTORY | O_NOFOLLOW` descriptors.
 * Every operation addresses a single path component under `/proc/self/fd/<parent>/`, preventing
 * symlink escapes; modes go through an entry descriptor and owners/times use `l*` calls.
 */
import * as NodeFS from "node:fs";
import * as NodeProcess from "node:process";
import * as NodeUtil from "node:util";

import { type Entry, type Kind, MAX_DEPTH } from "./ArchiveChecker.ts";
import {
  IMPLICIT_DIR,
  MODE_BITS,
  O_PATH,
  OWNER_ALL,
  PERMISSIONS,
  SETGID,
  SETUID,
  SHARED_DIR,
  SHARED_FILE,
  STAGED_DIR,
  STAGED_FILE,
} from "./FileModeBits.ts";
import { libc } from "./Libc.ts";
import { diskFullOf, entryError, refused } from "./WorkerRefusals.ts";

const {
  O_RDONLY,
  O_WRONLY,
  O_CREAT,
  O_EXCL,
  O_NOFOLLOW,
  O_DIRECTORY,
  O_NONBLOCK,
  S_IFMT,
  S_IFDIR,
  S_IFREG,
  S_IFLNK,
  S_IFIFO,
  S_IFSOCK,
  S_IRUSR,
} = NodeFS.constants;

const PINNED_DIR = O_PATH | O_DIRECTORY | O_NOFOLLOW;
const READ_FILE = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
const CREATE_FILE = O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW;
const IO_BUFFER = 1024 * 1024;

export const fdPath = (fd: number) => `/proc/self/fd/${fd}`;

export const at = (dir: number, name: string | Buffer): string | Buffer =>
  typeof name === "string"
    ? `${fdPath(dir)}/${name}`
    : Buffer.concat([Buffer.from(`${fdPath(dir)}/`), name]);

export const join = (dir: string, name: string) =>
  dir === "" ? name : name === "" ? dir : `${dir}/${name}`;

const dirname = (name: string) => {
  const slash = name.lastIndexOf("/");
  return slash === -1 ? "" : name.slice(0, slash);
};

const basename = (name: string) => name.slice(name.lastIndexOf("/") + 1);

const typeOf = (mode: number | bigint) => Number(mode) & S_IFMT;

interface Pin {
  readonly fd: number;
  uses: number;
  /** Dropped from the cache while in use; closed when the last use ends. */
  stale: boolean;
}

/** Caps cached directory descriptors to two max-depth chains plus headroom within the 1024-fd default limit. */
const MAX_PINS = 2 * MAX_DEPTH + 64;

/** Pinned directory root with an LRU cache of `O_PATH` directory descriptors; renames and removals invalidate descendants. */
export class Root {
  readonly fd: number;
  readonly path: string;
  readonly #pins = new Map<string, Pin>();

  private constructor(fd: number, path: string) {
    this.fd = fd;
    this.path = path;
  }

  /** Opens the mount point without `O_NOFOLLOW` so platform symlinks above the root work. */
  static open(path: string): Root {
    return new Root(NodeFS.openSync(path, O_PATH | O_DIRECTORY), path);
  }

  close() {
    this.forget("");
    NodeFS.closeSync(this.fd);
  }

  forget(rel: string) {
    for (const [key, pin] of this.#pins) {
      if (rel !== "" && key !== rel && !key.startsWith(`${rel}/`)) continue;
      this.#pins.delete(key);
      if (pin.uses === 0) NodeFS.closeSync(pin.fd);
      else pin.stale = true;
    }
  }

  #evict() {
    for (const [key, pin] of this.#pins) {
      if (this.#pins.size <= MAX_PINS) return;
      if (pin.uses > 0) continue;
      this.#pins.delete(key);
      NodeFS.closeSync(pin.fd);
    }
  }

  #nearest(rel: string): readonly [number, Pin | undefined] {
    for (let end = rel.length; end > 0; end = rel.lastIndexOf("/", end - 1)) {
      const key = rel.slice(0, end);
      const pin = this.#pins.get(key);
      if (pin === undefined) continue;
      this.#pins.delete(key);
      this.#pins.set(key, pin);
      return [end, pin];
    }
    return [0, undefined];
  }

  #pin(rel: string): { readonly fd: number; readonly release: () => void } {
    if (rel === "") return { fd: this.fd, release: () => undefined };
    let [done, pin] = this.#nearest(rel);
    while (done < rel.length) {
      const start = done === 0 ? 0 : done + 1;
      const slash = rel.indexOf("/", start);
      const end = slash === -1 ? rel.length : slash;
      const fd = NodeFS.openSync(at(pin?.fd ?? this.fd, rel.slice(start, end)), PINNED_DIR);
      pin = { fd, uses: 0, stale: false };
      this.#pins.set(rel.slice(0, end), pin);
      done = end;
    }
    const held = pin;
    if (held === undefined) throw new Error(`${rel}: nothing to pin`);
    held.uses += 1;
    this.#evict();
    return {
      fd: held.fd,
      release: () => {
        held.uses -= 1;
        if (held.uses === 0 && held.stale) NodeFS.closeSync(held.fd);
      },
    };
  }

  withDir<A>(rel: string, use: (fd: number) => A): A {
    const { fd, release } = this.#pin(rel);
    try {
      return use(fd);
    } finally {
      release();
    }
  }

  async withDirAsync<A>(rel: string, use: (fd: number) => Promise<A>): Promise<A> {
    const { fd, release } = this.#pin(rel);
    try {
      return await use(fd);
    } finally {
      release();
    }
  }

  withParent<A>(rel: string, use: (dir: number, base: string) => A): A {
    return this.withDir(dirname(rel), (dir) => use(dir, basename(rel)));
  }

  lstat(rel: string): NodeFS.BigIntStats {
    return rel === ""
      ? NodeFS.fstatSync(this.fd, { bigint: true })
      : this.withParent(rel, (dir, base) => NodeFS.lstatSync(at(dir, base), { bigint: true }));
  }

  lstatIfAny(rel: string): NodeFS.BigIntStats | undefined {
    try {
      return this.lstat(rel);
    } catch (error) {
      if (isMissingError(error)) return undefined;
      throw error;
    }
  }

  rename(from: string, to: string, flags = 0) {
    this.withParent(from, (fromDir, fromBase) =>
      this.withParent(to, (toDir, toBase) => {
        if (flags === 0) {
          NodeFS.renameSync(at(fromDir, fromBase), at(toDir, toBase));
          return;
        }
        const errno = libc().renameAt(fromDir, fromBase, toDir, toBase, flags);
        if (errno !== 0) throw errnoError(errno, `rename ${from} to ${to}`, "renameat2");
      }),
    );
    this.forget(from);
    this.forget(to);
  }

  mkdir(rel: string, mode: number) {
    this.withParent(rel, (dir, base) => NodeFS.mkdirSync(at(dir, base), { mode }));
  }

  removeAll(rel: string) {
    const found = this.lstatIfAny(rel);
    if (found === undefined) return;
    this.forget(rel);
    this.withParent(rel, (dir, base) => removeAt(dir, base, found));
  }

  empty(rel: string) {
    this.forget(rel);
    this.withDir(rel, emptyDir);
  }

  writable(rel: string): boolean {
    try {
      return this.withDir(rel, (fd) => {
        NodeFS.accessSync(fdPath(fd), NodeFS.constants.W_OK | NodeFS.constants.X_OK);
        return true;
      });
    } catch {
      return false;
    }
  }
}

const isMissingError = (error: unknown) =>
  error instanceof Error &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

const removeAt = (dir: number, name: string | Buffer, stat: NodeFS.BigIntStats) => {
  const path = at(dir, name);
  if (typeOf(stat.mode) !== S_IFDIR) {
    NodeFS.unlinkSync(path);
    return;
  }
  const fd = NodeFS.openSync(path, PINNED_DIR);
  try {
    ownerMayChange(fd);
    emptyDir(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
  NodeFS.rmdirSync(path);
};

/** Adds `u+rwx` on directories owned by the worker so it can traverse and empty read-only directories. */
const ownerMayChange = (fd: number) => {
  const stat = NodeFS.fstatSync(fd);
  if ((stat.mode & OWNER_ALL) === OWNER_ALL || stat.uid !== NodeProcess.geteuid?.()) return;
  NodeFS.chmodSync(fdPath(fd), (stat.mode | OWNER_ALL) & MODE_BITS);
};

const emptyDir = (fd: number) => {
  for (const name of NodeFS.readdirSync(fdPath(fd), { encoding: "buffer" })) {
    removeAt(fd, name, NodeFS.lstatSync(at(fd, name), { bigint: true }));
  }
};

const onEntry = <A>(name: string, call: () => A): A => {
  try {
    return call();
  } catch (error) {
    throw entryError(name, error);
  }
};

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const decodeUtf8 = (raw: Buffer, path: string, reason: string): string => {
  try {
    return strictUtf8.decode(raw);
  } catch {
    throw refused(path, reason);
  }
};

const sequenceAt = (raw: Buffer, index: number) => {
  for (let length = 1; length <= 4 && index + length <= raw.length; length += 1) {
    try {
      strictUtf8.decode(raw.subarray(index, index + length));
      return length;
    } catch {
      // A longer sequence may still be valid.
    }
  }
  return 0;
};

export const printable = (raw: Buffer): string => {
  let shown = "";
  let start = 0;
  let index = 0;
  while (index < raw.length) {
    const length = sequenceAt(raw, index);
    if (length > 0) {
      index += length;
      continue;
    }
    const hex = (raw[index] ?? 0).toString(16).toUpperCase().padStart(2, "0");
    shown += `${raw.subarray(start, index).toString("utf8")}\\x${hex}`;
    index += 1;
    start = index;
  }
  return shown + raw.subarray(start).toString("utf8");
};

/** Refuses non-UTF-8 filenames because archives and JSON cannot represent them losslessly. */
const namesOf = (fd: number, rel: string): ReadonlyArray<string> =>
  onEntry(rel, () => NodeFS.readdirSync(fdPath(fd), { encoding: "buffer" }))
    .map((raw) =>
      decodeUtf8(raw, join(rel, printable(raw)), "the name is not UTF-8: rename or remove it"),
    )
    .toSorted();

export interface Skipped {
  readonly sockets: number;
  readonly devices: number;
}

export interface Item {
  readonly entry: Entry;
  readonly contents?: () => Iterable<Buffer>;
  /** A regular file's descriptor, opened read-only only if it is still the inode walked. */
  readonly open?: () => number;
}

interface Seen {
  readonly dev: bigint;
  readonly ino: bigint;
}

const sameInode = (a: Seen, b: Seen) => a.dev === b.dev && a.ino === b.ino;

const isDenied = (error: unknown) =>
  error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM");

/**
 * Opens a regular file only if it still matches `seen` (never following symlinks or FIFOs),
 * temporarily adding `u+r` via an `O_PATH` descriptor if the worker owns it.
 */
const openSeen = (dir: number, base: string, seen: Seen): number | undefined => {
  const same = (fd: number) => {
    const now = NodeFS.fstatSync(fd, { bigint: true });
    return typeOf(now.mode) === S_IFREG && sameInode(now, seen);
  };
  let fd: number;
  try {
    fd = NodeFS.openSync(at(dir, base), READ_FILE);
  } catch (error) {
    if (!isDenied(error)) throw error;
    const opened = openOwnUnreadable(dir, base, seen);
    if (opened === undefined) throw error;
    fd = opened;
  }
  if (same(fd)) return fd;
  NodeFS.closeSync(fd);
  return undefined;
};

const openOwnUnreadable = (dir: number, base: string, seen: Seen): number | undefined => {
  const pinned = NodeFS.openSync(at(dir, base), O_PATH | O_NOFOLLOW);
  try {
    const stat = NodeFS.fstatSync(pinned, { bigint: true });
    if (
      typeOf(stat.mode) !== S_IFREG ||
      !sameInode(stat, seen) ||
      Number(stat.uid) !== NodeProcess.geteuid?.() ||
      (Number(stat.mode) & S_IRUSR) !== 0
    ) {
      return undefined;
    }
    const mode = Number(stat.mode) & MODE_BITS;
    NodeFS.chmodSync(fdPath(pinned), mode | S_IRUSR);
    try {
      return NodeFS.openSync(fdPath(pinned), O_RDONLY | O_NONBLOCK);
    } finally {
      NodeFS.chmodSync(fdPath(pinned), mode);
    }
  } finally {
    NodeFS.closeSync(pinned);
  }
};

const openWalked = (dir: number, base: string, seen: NodeFS.BigIntStats, name: string) => {
  const fd = onEntry(name, () => openSeen(dir, base, seen));
  if (fd === undefined) throw new Error(`${name} changed while it was read`);
  return fd;
};

/** Reads `size` bytes from `fd`, then closes it; fails if the file ends sooner. */
export const readExactly = function* (fd: number, size: number, name: string) {
  try {
    let left = size;
    while (left > 0) {
      const buffer = Buffer.allocUnsafe(Math.min(IO_BUFFER, left));
      const read = NodeFS.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) throw new Error(`${name} shrank while it was read`);
      left -= read;
      yield buffer.subarray(0, read);
    }
  } finally {
    NodeFS.closeSync(fd);
  }
};

export const openRegular = (root: Root, rel: string): number | undefined =>
  root.withParent(rel, (dir, base) => {
    const seen = NodeFS.lstatSync(at(dir, base), { bigint: true });
    if (typeOf(seen.mode) !== S_IFREG) return undefined;
    return openSeen(dir, base, seen);
  });

export interface WalkOptions {
  readonly dir: string;
  /** Skips this inode (used to exclude an archive being written inside the tree). */
  readonly skip?: Seen;
  readonly exclude?: ReadonlySet<string>;
  /** Leaves out these names, of any kind, with everything below them. */
  readonly leaveOut?: ReadonlySet<string>;
  /**
   * Shared by several walks, so a file linked from two of them is one: `as` names this one's top.
   * With "apart", every name is a file with its own contents.
   */
  readonly links?: { readonly names: Map<string, string>; readonly as: string } | "apart";
}

/** Walks parents before children without following symlinks; emits multi-link regular files once and later names as hard links. */
export const walk = async (
  root: Root,
  options: WalkOptions,
  visit: (item: Item) => Promise<void> | void,
): Promise<Skipped> => {
  let sockets = 0;
  let devices = 0;
  const links = options.links ?? { names: new Map<string, string>(), as: "" };

  const itemOf = (dir: number, base: string, name: string, stat: NodeFS.BigIntStats) => {
    if (options.skip !== undefined && sameInode(stat, options.skip)) return undefined;
    if (options.exclude?.has(name) === true && typeOf(stat.mode) !== S_IFDIR) return undefined;
    if (options.leaveOut?.has(name) === true) return undefined;
    const common = {
      name,
      mode: Number(stat.mode) & MODE_BITS,
      uid: Number(stat.uid),
      gid: Number(stat.gid),
      size: 0,
      link: "",
      mtime: new Date(Number(stat.mtimeMs)),
    };
    switch (typeOf(stat.mode)) {
      case S_IFDIR:
        return { entry: { ...common, kind: "directory" } } satisfies Item;
      case S_IFREG: {
        const key = `${stat.dev}:${stat.ino}`;
        // With one name left it is no link: its inode may be a deleted file's, used again.
        const linked = links !== "apart" && stat.nlink > 1n;
        const first = linked ? links.names.get(key) : undefined;
        if (first !== undefined) {
          return { entry: { ...common, kind: "hard link", link: first } } satisfies Item;
        }
        if (linked) links.names.set(key, join(links.as, name));
        return {
          entry: { ...common, kind: "regular file", size: Number(stat.size) },
          contents: function* () {
            yield* readExactly(openWalked(dir, base, stat, name), Number(stat.size), name);
          },
          open: () => openWalked(dir, base, stat, name),
        } satisfies Item;
      }
      case S_IFLNK: {
        const raw = onEntry(name, () => NodeFS.readlinkSync(at(dir, base), "buffer"));
        return {
          entry: {
            ...common,
            kind: "symlink",
            link: decodeUtf8(raw, name, "the symlink's target is not UTF-8"),
          },
        } satisfies Item;
      }
      case S_IFIFO:
        return { entry: { ...common, kind: "FIFO" } } satisfies Item;
      case S_IFSOCK:
        sockets += 1;
        return undefined;
      default:
        devices += 1;
        return undefined;
    }
  };

  const walkDir = async (fd: number, rel: string): Promise<void> => {
    for (const base of namesOf(fd, rel)) {
      const name = join(rel, base);
      const stat = onEntry(name, () => NodeFS.lstatSync(at(fd, base), { bigint: true }));
      const item = itemOf(fd, base, name, stat);
      if (item === undefined) continue;
      await visit(item);
      if (item.entry.kind !== "directory") continue;
      const child = onEntry(name, () => NodeFS.openSync(at(fd, base), PINNED_DIR));
      try {
        if (!sameInode(NodeFS.fstatSync(child, { bigint: true }), stat)) {
          throw new Error(`${name} changed while it was read`);
        }
        await walkDir(child, name);
      } finally {
        NodeFS.closeSync(child);
      }
    }
  };

  const top = onEntry("", () => root.lstat(options.dir));
  if (options.dir === "" || typeOf(top.mode) === S_IFDIR) {
    await root.withDirAsync(options.dir, async (fd) => {
      const item = itemOf(fd, ".", "", top);
      if (item !== undefined) await visit(item);
      await walkDir(fd, "");
    });
  } else {
    await root.withDirAsync(dirname(options.dir), async (dir) => {
      const item = itemOf(dir, basename(options.dir), "", top);
      if (item !== undefined) await visit(item);
    });
  }
  return { sockets, devices };
};

export interface Owner {
  readonly uid: number;
  readonly gid: number;
}

const sameOwner = (a: Owner, b: Owner) => a.uid === b.uid && a.gid === b.gid;

export interface WriterOptions {
  readonly prefix?: string;
  readonly chown?: (entry: Entry) => Owner;
  /** Defers ownership until `chownAll()` so entries stay owned by the writer while modes and ACLs are normalized. */
  readonly deferredOwner?: Owner;
  /** Drops setuid, setgid, and sticky bits on all entries; otherwise strips setuid/setgid only on non-directories. */
  readonly stripAll?: boolean;
  /** Applies shared-group bits (`u+rwx,g+rwxs` on directories, `g+rw` on other entries). */
  readonly shared?: boolean;
  readonly applyRoot?: boolean;
  /** Adds `u+rwx` on directories so the owner can always traverse and remove extracted directories (e.g., tar `000` or zip `0600`). */
  readonly ownerAccess?: boolean;
}

interface PendingDir {
  readonly name: string;
  mode: number;
  mtime: Date | undefined;
  owner: Owner | undefined;
}

export type Contents = AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

/**
 * Writes validated entries without overwriting. Stages directories writable and applies final
 * modes and mtimes deepest-first in `finish()` so read-only directories do not block their children.
 */
export class Writer {
  readonly #root: Root;
  readonly #options: WriterOptions;
  readonly #prefix: string;
  readonly #dirs: Array<PendingDir> = [];
  readonly #dirIndex = new Map<string, number>();
  readonly #exceptions = new Map<string, Owner>();
  readonly #hardlinks = new Set<string>();
  #rootEntry: Entry | undefined;

  constructor(root: Root, options: WriterOptions = {}) {
    this.#root = root;
    this.#options = options;
    this.#prefix = options.prefix ?? "";
  }

  #place(name: string) {
    return join(this.#prefix, name);
  }

  #modeOf(kind: Kind, mode: number) {
    let result = mode;
    if (this.#options.stripAll === true) result &= PERMISSIONS;
    else if (kind !== "directory") result &= ~(SETUID | SETGID);
    if (this.#options.shared === true) {
      result |= kind === "directory" ? SHARED_DIR : SHARED_FILE;
    }
    if (this.#options.ownerAccess === true && kind === "directory") result |= OWNER_ALL;
    return result & MODE_BITS;
  }

  #ownerOf(entry: Entry): Owner | undefined {
    const chown = this.#options.chown;
    if (chown === undefined) return undefined;
    const owner = chown(entry);
    const deferred = this.#options.deferredOwner;
    if (deferred === undefined) return owner;
    if (!sameOwner(owner, deferred)) this.#exceptions.set(entry.name, owner);
    return undefined;
  }

  #parents(name: string) {
    const dir = dirname(name);
    if (dir === "" || this.#dirIndex.has(dir)) return;
    this.#parents(dir);
    this.#mkdir({
      name: dir,
      kind: "directory",
      mode: IMPLICIT_DIR,
      uid: 0,
      gid: 0,
      size: 0,
      link: "",
      mtime: undefined,
    });
  }

  #mkdir(entry: Entry) {
    try {
      this.#root.mkdir(this.#place(entry.name), STAGED_DIR);
    } catch (error) {
      throw diskFullOf(entry.name, error);
    }
    this.#dirIndex.set(entry.name, this.#dirs.length);
    this.#dirs.push({
      name: entry.name,
      mode: this.#modeOf("directory", entry.mode),
      mtime: entry.mtime,
      owner: this.#ownerOf(entry),
    });
  }

  async write(entry: Entry, contents?: Contents): Promise<void> {
    if (entry.name === "") {
      this.#rootEntry = entry;
      this.#ownerOf(entry);
      return;
    }
    this.#parents(entry.name);
    const place = this.#place(entry.name);
    try {
      switch (entry.kind) {
        case "directory": {
          const index = this.#dirIndex.get(entry.name);
          const pending = index === undefined ? undefined : this.#dirs[index];
          if (pending === undefined) {
            this.#mkdir(entry);
            return;
          }
          pending.mode = this.#modeOf("directory", entry.mode);
          pending.mtime = entry.mtime;
          pending.owner = this.#ownerOf(entry);
          return;
        }
        case "regular file":
          await this.#writeFile(place, entry, contents ?? []);
          return;
        case "symlink":
          this.#root.withParent(place, (dir, base) => {
            const path = at(dir, base);
            NodeFS.symlinkSync(entry.link, path);
            if (entry.mtime !== undefined) NodeFS.lutimesSync(path, entry.mtime, entry.mtime);
            const owner = this.#ownerOf(entry);
            if (owner !== undefined) NodeFS.lchownSync(path, owner.uid, owner.gid);
          });
          return;
        case "hard link":
          this.#root.withParent(this.#place(entry.link), (fromDir, fromBase) =>
            this.#root.withParent(place, (dir, base) =>
              NodeFS.linkSync(at(fromDir, fromBase), at(dir, base)),
            ),
          );
          if (this.#options.deferredOwner !== undefined) this.#hardlinks.add(entry.name);
          return;
        case "FIFO":
          this.#mkfifo(place, entry);
          return;
      }
    } catch (error) {
      throw diskFullOf(entry.name, error);
    }
  }

  async #writeFile(place: string, entry: Entry, contents: Contents) {
    const fd = this.#root.withParent(place, (dir, base) =>
      NodeFS.openSync(at(dir, base), CREATE_FILE, STAGED_FILE),
    );
    try {
      let written = 0;
      for await (const chunk of contents) {
        if (written + chunk.byteLength > entry.size) {
          throw new Error(`${entry.name} holds more than its ${entry.size} bytes`);
        }
        let offset = 0;
        while (offset < chunk.byteLength) {
          offset += NodeFS.writeSync(fd, chunk, offset, chunk.byteLength - offset);
        }
        written += chunk.byteLength;
      }
      if (written !== entry.size) {
        throw new Error(`${entry.name} ended after ${written} of ${entry.size} bytes`);
      }
      if (entry.mtime !== undefined) NodeFS.futimesSync(fd, entry.mtime, entry.mtime);
      NodeFS.fchmodSync(fd, this.#modeOf(entry.kind, entry.mode));
      const owner = this.#ownerOf(entry);
      if (owner !== undefined) NodeFS.fchownSync(fd, owner.uid, owner.gid);
    } finally {
      NodeFS.closeSync(fd);
    }
  }

  #mkfifo(place: string, entry: Entry) {
    const { mkfifoAt } = libc();
    this.#root.withParent(place, (dir, base) => {
      const errno = mkfifoAt(dir, base, STAGED_FILE);
      if (errno !== 0) throw errnoError(errno, `mkfifo ${entry.name}`, "mknodat");
      settle(
        dir,
        base,
        S_IFIFO,
        entry.mtime,
        this.#modeOf(entry.kind, entry.mode),
        this.#ownerOf(entry),
      );
    });
  }

  finish() {
    for (const dir of this.#dirs.toReversed()) {
      this.#root.withParent(this.#place(dir.name), (parent, base) =>
        settle(parent, base, S_IFDIR, dir.mtime, dir.mode, dir.owner),
      );
    }
    const rootEntry = this.#rootEntry;
    if (this.#options.applyRoot !== true || rootEntry === undefined) return;
    this.#root.withDir(this.#place(""), (fd) => {
      const path = fdPath(fd);
      if (rootEntry.mtime !== undefined) NodeFS.utimesSync(path, rootEntry.mtime, rootEntry.mtime);
      NodeFS.chmodSync(path, this.#modeOf("directory", rootEntry.mode));
    });
  }

  /** Applies `deferredOwner` (or `chown` overrides) across the tree, skipping hard links created by `write()`. */
  chownAll() {
    const fallback = this.#options.deferredOwner;
    if (fallback === undefined) return;
    const ownerOf = (name: string) => this.#exceptions.get(name) ?? fallback;
    const chownDir = (fd: number, rel: string) => {
      for (const name of NodeFS.readdirSync(fdPath(fd))) {
        const child = join(rel, name);
        if (this.#hardlinks.has(child)) continue;
        const owner = ownerOf(child);
        NodeFS.lchownSync(at(fd, name), owner.uid, owner.gid);
        if (typeOf(NodeFS.lstatSync(at(fd, name)).mode) !== S_IFDIR) continue;
        const dir = NodeFS.openSync(at(fd, name), PINNED_DIR);
        try {
          chownDir(dir, child);
        } finally {
          NodeFS.closeSync(dir);
        }
      }
    };
    this.#root.withDir(this.#place(""), (fd) => {
      const owner = ownerOf("");
      NodeFS.chownSync(fdPath(fd), owner.uid, owner.gid);
      chownDir(fd, "");
    });
  }
}

export const errnoError = (errno: number, what: string, syscall: string) => {
  const code = NodeUtil.getSystemErrorName(-errno);
  return Object.assign(new Error(`${what}: ${code}`), { code, errno: -errno, syscall });
};

/** Applies mtime, mode, and owner through an `O_PATH | O_NOFOLLOW` descriptor after verifying the file type. */
const settle = (
  dir: number,
  base: string,
  type: number,
  mtime: Date | undefined,
  mode: number,
  owner: Owner | undefined,
) => {
  const fd = NodeFS.openSync(at(dir, base), O_PATH | O_NOFOLLOW);
  try {
    if (typeOf(NodeFS.fstatSync(fd).mode) !== type) {
      throw new Error(`${base} changed while it was written`);
    }
    const path = fdPath(fd);
    if (mtime !== undefined) NodeFS.utimesSync(path, mtime, mtime);
    NodeFS.chmodSync(path, mode);
    if (owner !== undefined) NodeFS.chownSync(path, owner.uid, owner.gid);
  } finally {
    NodeFS.closeSync(fd);
  }
};
