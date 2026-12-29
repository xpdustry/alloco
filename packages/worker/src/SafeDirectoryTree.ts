/**
 * Reads and writes a directory tree through descriptors. A folder is opened one component at a
 * time, `O_NOFOLLOW`, and its entries are named under `/proc/self/fd/<folder>/`: a symlink put on
 * a path meanwhile fails the job and never leads it elsewhere.
 */
import * as NodeFS from "node:fs";
import * as NodeProcess from "node:process";

import type { Entry } from "./ArchiveChecker.ts";
import {
  IMPLICIT_DIR,
  MODE_BITS,
  O_PATH,
  OWNER_ALL,
  PERMISSIONS,
  SHARED_DIR,
  SHARED_FILE,
  STAGED_DIR,
  STAGED_FILE,
} from "./FileModeBits.ts";
import * as Libc from "./Libc.ts";
import { errnoCode, isMissing, named, onEntry, refused } from "./WorkerRefusals.ts";

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK, S_IRUSR } =
  NodeFS.constants;

const PINNED_DIR = O_PATH | O_DIRECTORY | O_NOFOLLOW;
export const READ_FILE = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
export const CREATE_FILE = O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW;
const IO_BUFFER = 1024 * 1024;

export const fdPath = (fd: number) => `/proc/self/fd/${fd}`;

const at = (dir: number, name: string) => `${fdPath(dir)}/${name}`;

export const join = (dir: string, name: string) =>
  dir === "" ? name : name === "" ? dir : `${dir}/${name}`;

export const dirname = (name: string) => name.slice(0, Math.max(0, name.lastIndexOf("/")));

export const basename = (name: string) => name.slice(name.lastIndexOf("/") + 1);

export class Root {
  readonly fd: number;
  /** The folder last opened: entries mostly come folder by folder. */
  #last: { readonly rel: string; readonly fd: number } | undefined;

  constructor(path: string) {
    this.fd = NodeFS.openSync(path, O_PATH | O_DIRECTORY);
  }

  close() {
    this.#forget();
    NodeFS.closeSync(this.fd);
  }

  #forget() {
    if (this.#last !== undefined) NodeFS.closeSync(this.#last.fd);
    this.#last = undefined;
  }

  /** A descriptor of the folder `rel`, for the caller to close. */
  open(rel: string): number {
    let fd = NodeFS.openSync(at(this.fd, ""), O_PATH | O_DIRECTORY);
    for (const part of rel === "" ? [] : rel.split("/")) {
      const parent = fd;
      try {
        fd = NodeFS.openSync(at(parent, part), PINNED_DIR);
      } finally {
        NodeFS.closeSync(parent);
      }
    }
    return fd;
  }

  /** A path to `rel` that holds until the next call. */
  at(rel: string): string {
    const dir = dirname(rel);
    if (this.#last?.rel !== dir) {
      const fd = this.open(dir);
      this.#forget();
      this.#last = { rel: dir, fd };
    }
    return at(this.#last?.fd ?? this.fd, basename(rel));
  }

  /** `undefined` when nothing is there. */
  lstat(rel: string): NodeFS.Stats | undefined {
    try {
      return NodeFS.lstatSync(this.at(rel));
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  list(rel: string): ReadonlyArray<string> {
    return NodeFS.readdirSync(`${this.at(rel)}/`).toSorted();
  }

  /** Runs `use` with a path to each of two entries. */
  both(from: string, to: string, use: (from: string, to: string) => void) {
    const dir = this.open(dirname(from));
    try {
      use(at(dir, basename(from)), this.at(to));
    } finally {
      NodeFS.closeSync(dir);
    }
  }

  /** What happens when `to` is there: it is replaced, trades places, or fails the rename. */
  rename(from: string, to: string, taken: Libc.Taken | "replace") {
    try {
      this.both(from, to, (source, target) => {
        if (taken === "replace") NodeFS.renameSync(source, target);
        else Libc.rename(source, target, taken);
      });
    } finally {
      this.#forget();
    }
  }

  removeAll(rel: string) {
    if (this.lstat(rel) === undefined) return;
    const dir = this.open(dirname(rel));
    this.#forget();
    try {
      removeIn(dir, Buffer.from(basename(rel)));
    } finally {
      NodeFS.closeSync(dir);
    }
  }

  empty() {
    this.#forget();
    emptyDir(this.fd);
  }
}

/** Names are bytes here: what a server left need not be UTF-8. */
const removeIn = (dir: number, name: Buffer) => {
  const path = Buffer.concat([Buffer.from(at(dir, "")), name]);
  if (!NodeFS.lstatSync(path).isDirectory()) {
    NodeFS.unlinkSync(path);
    return;
  }
  const fd = NodeFS.openSync(path, PINNED_DIR);
  try {
    emptyDir(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
  NodeFS.rmdirSync(path);
};

const emptyDir = (fd: number) => {
  const { mode, uid } = NodeFS.fstatSync(fd);
  if ((mode & OWNER_ALL) !== OWNER_ALL && uid === NodeProcess.geteuid?.()) {
    NodeFS.chmodSync(fdPath(fd), (mode | OWNER_ALL) & MODE_BITS);
  }
  for (const name of NodeFS.readdirSync(at(fd, ""), { encoding: "buffer" })) removeIn(fd, name);
};

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Archives and JSON cannot carry a name that is not UTF-8. */
const decoded = (raw: Buffer, entry: string, what: string) => {
  try {
    return strictUtf8.decode(raw);
  } catch {
    throw refused(entry, `${what} is not UTF-8. Rename or remove it.`);
  }
};

export interface Item {
  readonly entry: Entry;
  /** A regular file's descriptor, for the caller to close. */
  readonly open: () => number;
}

/** A regular file's bytes: exactly as many as its entry says. */
export const contentsOf = function* (
  { entry, open }: Item,
  read?: (bytes: number) => void,
): Generator<Buffer> {
  if (entry.kind !== "regular file" || entry.size === 0) return;
  const fd = open();
  try {
    for (let left = entry.size; left > 0;) {
      const buffer = Buffer.allocUnsafe(Math.min(IO_BUFFER, left));
      const bytes = NodeFS.readSync(fd, buffer, 0, buffer.length, null);
      if (bytes === 0) throw new Error(`${entry.name} shrank while it was read`);
      left -= bytes;
      yield buffer.subarray(0, bytes);
      read?.(bytes);
    }
  } finally {
    NodeFS.closeSync(fd);
  }
};

/** The file `pinned` names, opened by its owner although its mode refuses that. Its mode stays. */
const openOwn = (pinned: number): number | undefined => {
  const path = fdPath(pinned);
  const { mode, uid } = NodeFS.fstatSync(pinned);
  if (uid !== NodeProcess.geteuid?.() || (mode & S_IRUSR) !== 0) return undefined;
  NodeFS.chmodSync(path, (mode | S_IRUSR) & MODE_BITS);
  try {
    return NodeFS.openSync(path, O_RDONLY | O_NONBLOCK);
  } finally {
    NodeFS.chmodSync(path, mode & MODE_BITS);
  }
};

export interface WalkOptions {
  /** The folder or file to walk, `""` for the root itself. */
  readonly dir: string;
  /** Its name in what is yielded: every entry below it is `<as>/<name>`. */
  readonly as?: string;
  /** Leaves out an entry and what is below it. */
  readonly without?: (name: string, stat: NodeFS.BigIntStats) => boolean;
  /** The first name of each file with several, shared by walks into one archive. `null`: each name is a file. */
  readonly links?: Map<string, string> | null;
}

/** Yields a folder before what is in it. Sockets and devices are left out. */
export const walk = function* (root: Root, options: WalkOptions): Generator<Item> {
  const links = options.links === undefined ? new Map<string, string>() : options.links;

  const kindOf = (path: string, name: string, stat: NodeFS.BigIntStats) => {
    const plain = { size: 0, link: "" };
    if (stat.isDirectory()) return { ...plain, kind: "directory" } as const;
    if (stat.isFIFO()) return { ...plain, kind: "FIFO" } as const;
    if (stat.isSymbolicLink()) {
      const link = decoded(NodeFS.readlinkSync(path, "buffer"), name, "the symlink's target");
      return { ...plain, kind: "symlink", link } as const;
    }
    if (!stat.isFile()) return undefined;
    // With one name left it is no link: its inode may be a deleted file's, used again.
    if (links !== null && stat.nlink > 1n) {
      const inode = `${stat.dev}:${stat.ino}`;
      const first = links.get(inode);
      if (first !== undefined) return { ...plain, kind: "hard link", link: first } as const;
      links.set(inode, name);
    }
    return { kind: "regular file", size: Number(stat.size), link: "" } as const;
  };

  const visit = function* (dir: number, base: string, name: string): Generator<Item> {
    const path = at(dir, base);
    const stat = onEntry(name, () => NodeFS.lstatSync(path, { bigint: true }));
    if (options.without?.(name, stat) === true) return;
    const kind = onEntry(name, () => kindOf(path, name, stat));
    if (kind === undefined) return;
    const open = (flags: number) => {
      const fd = NodeFS.openSync(path, flags);
      const now = NodeFS.fstatSync(fd, { bigint: true });
      if (now.ino === stat.ino && now.dev === stat.dev) return fd;
      NodeFS.closeSync(fd);
      throw new Error(`${name} changed while it was read`);
    };
    const openFile = () => {
      try {
        return open(READ_FILE);
      } catch (error) {
        if (errnoCode(error) !== "EACCES") throw error;
        const pinned = open(O_PATH | O_NOFOLLOW);
        try {
          const fd = openOwn(pinned);
          if (fd === undefined) throw error;
          return fd;
        } finally {
          NodeFS.closeSync(pinned);
        }
      }
    };
    const entry: Entry = {
      ...kind,
      name,
      mode: Number(stat.mode) & MODE_BITS,
      uid: Number(stat.uid),
      gid: Number(stat.gid),
      mtime: new Date(Number(stat.mtimeMs)),
    };
    yield { entry, open: () => onEntry(name, openFile) };
    if (entry.kind !== "directory") return;
    const fd = onEntry(name, () => open(base === "" ? O_PATH | O_DIRECTORY : PINNED_DIR));
    try {
      const names = onEntry(name, () => NodeFS.readdirSync(at(fd, ""), { encoding: "buffer" }));
      const nameOf = (raw: Buffer) => decoded(raw, join(name, raw.toString("utf8")), "the name");
      for (const child of names.map(nameOf).toSorted()) {
        yield* visit(fd, child, join(name, child));
      }
    } finally {
      NodeFS.closeSync(fd);
    }
  };

  const parent = root.open(dirname(options.dir));
  try {
    yield* visit(parent, basename(options.dir), options.as ?? "");
  } finally {
    NodeFS.closeSync(parent);
  }
};

/**
 * The mode `entry` lands with. Only a backup keeps a folder's setgid and sticky bits, and may
 * leave a folder closed to its owner. No file keeps a special bit.
 */
export const landingMode = (
  { kind, mode }: Entry,
  { backup, shared }: { readonly backup: boolean; readonly shared: boolean },
) =>
  kind === "directory"
    ? (backup ? mode : (mode & PERMISSIONS) | OWNER_ALL) | (shared ? SHARED_DIR : 0)
    : (mode & PERMISSIONS) | (shared ? SHARED_FILE : 0);

export type Contents = AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

export const writeAll = (fd: number, chunk: Uint8Array) => {
  for (let offset = 0; offset < chunk.byteLength;) {
    offset += NodeFS.writeSync(fd, chunk, offset, chunk.byteLength - offset);
  }
};

export interface WriterOptions {
  /** The folder of the root to write in. */
  readonly into?: string;
  readonly mode: (entry: Entry) => number;
  readonly owner?: { readonly uid: number; readonly gid: number };
}

/** Writes checked entries, never over one that is there. */
export class Writer {
  readonly #root: Root;
  readonly #options: WriterOptions;
  readonly #dirs = new Map<string, Entry>();

  constructor(root: Root, options: WriterOptions) {
    this.#root = root;
    this.#options = options;
  }

  #place(name: string) {
    return join(this.#options.into ?? "", name);
  }

  #mkdir(entry: Entry) {
    if (!this.#dirs.has(entry.name) && entry.name !== "") {
      this.#parents(entry.name);
      NodeFS.mkdirSync(this.#root.at(this.#place(entry.name)), { mode: STAGED_DIR });
    }
    this.#dirs.set(entry.name, entry);
  }

  /** Makes the folders above `name` that no entry named. */
  #parents(name: string) {
    const dir = dirname(name);
    if (dir === "" || this.#dirs.has(dir)) return;
    const plain = { mode: IMPLICIT_DIR, uid: 0, gid: 0, size: 0, link: "", mtime: undefined };
    this.#mkdir({ ...plain, name: dir, kind: "directory" });
  }

  async write(entry: Entry, contents: Contents): Promise<void> {
    try {
      if (entry.kind === "directory") {
        this.#mkdir(entry);
        return;
      }
      this.#parents(entry.name);
      const place = this.#place(entry.name);
      switch (entry.kind) {
        case "regular file":
          await this.#writeFile(this.#root.at(place), entry, contents);
          return;
        case "hard link":
          this.#root.both(this.#place(entry.link), place, NodeFS.linkSync);
          return;
        case "FIFO":
          Libc.mkfifo(this.#root.at(place), STAGED_FILE);
          this.#settle(entry);
          return;
        case "symlink": {
          const path = this.#root.at(place);
          const { mtime } = entry;
          const { owner } = this.#options;
          NodeFS.symlinkSync(entry.link, path);
          if (mtime !== undefined) NodeFS.lutimesSync(path, mtime, mtime);
          if (owner !== undefined) NodeFS.lchownSync(path, owner.uid, owner.gid);
        }
      }
    } catch (error) {
      throw named(entry.name, error);
    }
  }

  async #writeFile(path: string, entry: Entry, contents: Contents) {
    const fd = NodeFS.openSync(path, CREATE_FILE, STAGED_FILE);
    try {
      let written = 0;
      for await (const chunk of contents) {
        written += chunk.byteLength;
        if (written > entry.size) break;
        writeAll(fd, chunk);
      }
      if (written !== entry.size) throw new Error(`${entry.name} is not ${entry.size} bytes long`);
      this.#settleFd(fd, entry);
    } finally {
      NodeFS.closeSync(fd);
    }
  }

  /** The owner last: a worker without `CAP_FOWNER` changes only what it owns. */
  #settleFd(fd: number, entry: Entry) {
    const { mode, owner } = this.#options;
    const path = fdPath(fd);
    if (entry.mtime !== undefined) NodeFS.utimesSync(path, entry.mtime, entry.mtime);
    NodeFS.chmodSync(path, mode(entry));
    if (owner !== undefined) NodeFS.chownSync(path, owner.uid, owner.gid);
  }

  #settle(entry: Entry) {
    const fd = NodeFS.openSync(this.#root.at(this.#place(entry.name)), O_PATH | O_NOFOLLOW);
    try {
      this.#settleFd(fd, entry);
    } finally {
      NodeFS.closeSync(fd);
    }
  }

  /** Gives folders their modes and times, deepest first, once nothing more lands in them. */
  finish() {
    for (const [name, entry] of [...this.#dirs].toReversed()) {
      onEntry(name, () => this.#settle(entry));
    }
  }
}
