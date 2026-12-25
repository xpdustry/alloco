/**
 * Validates archive/seed tree entries before landing: enforces relative paths without `..`,
 * Linux `NAME_MAX`/`PATH_MAX`, `MAX_DEPTH`, uniqueness, no children under non-directories,
 * hard links only to earlier regular files, space/inode room budgets, and the shape alloco's
 * managed files need. Symlink targets are stored as opaque data and never followed when landing.
 */
import * as Predicate from "effect/Predicate";
import type * as TarStream from "tar-stream";

import { MODE_BITS } from "./FileModeBits.ts";
import { DiskFull, type Footprint, NO_FOOTPRINT, type Refused, refused } from "./WorkerRefusals.ts";

export type Kind = "directory" | "regular file" | "symlink" | "hard link" | "FIFO";

export interface Entry {
  /** Relative `/`-separated path (`""` for root). */
  readonly name: string;
  readonly kind: Kind;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly size: number;
  /** Raw symlink target, or cleaned hard-link target path. */
  readonly link: string;
  readonly mtime: Date | undefined;
}

const NAME_MAX = 255;
export const PATH_MAX = 4096;
export const MAX_DEPTH = 128;
// Caps Checker memory (~250 bytes per path-tree node).
const DEFAULT_MAX_NODES = 2_000_000;
// ext4 stores symlinks <= 59 bytes inline in the inode with no data block.
const FAST_SYMLINK_BYTES = 59;
const DEFAULT_BLOCK_BYTES = 4096;
// Largest valid 32-bit Unix uid/gid (`0xffffffff` is `(uid_t)-1`, "leave unchanged" in chown(2)).
const MAX_UNIX_ID = 0xffff_fffe;

const bytesOf = (text: string) => Buffer.byteLength(text, "utf8");

// tar-stream and yauzl decode invalid UTF-8 to U+FFFD; reject to avoid landing under a mangled name.
const REPLACEMENT = "\uFFFD";

export const clean = (name: string): string | Refused => {
  if (name.startsWith("/")) return refused(name, "absolute paths are refused");
  if (name.includes("\0")) return refused(name, "a name holds a NUL byte");
  const parts: Array<string> = [];
  for (const part of name.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") return refused(name, '".." is refused');
    if (bytesOf(part) > NAME_MAX) {
      return refused(name, `a name is longer than ${NAME_MAX} bytes`);
    }
    parts.push(part);
  }
  return parts.join("/");
};

export interface Room {
  readonly bytes: number;
  readonly inodes: number | null;
  readonly blockBytes: number;
}

export const depthProblem = (name: string): string | undefined =>
  name.split("/").length > MAX_DEPTH
    ? `the path is more than ${MAX_DEPTH} directories deep`
    : undefined;

export interface Policy {
  /** Destination root path; every entry's full path must fit `PATH_MAX` below it. */
  readonly base: string;
  readonly room?: Room | null | undefined;
  readonly reserved?: (name: string) => boolean;
  readonly maxNodes?: number;
  /**
   * Paths of files alloco manages, written again before every start. An entry there may be
   * anything but a directory, and does not land; nothing may lie below one, and each directory
   * leading to one must stay a directory.
   */
  readonly managed?: ReadonlyArray<string>;
}

interface Node {
  readonly id: number;
  readonly parent: Node | undefined;
  readonly name: string;
  readonly kind: Kind;
  explicit: boolean;
  /** For a regular file or hard link: the landed node holding its data, `undefined` if none lands. */
  data?: Node | undefined;
}

const linkProblem = (target: string): string | undefined => {
  if (target === "") return "the symlink has no target";
  if (bytesOf(target) >= PATH_MAX) {
    return `the symlink's target is longer than ${PATH_MAX - 1} bytes`;
  }
  if (target.includes("\0")) return "the symlink's target holds a NUL byte";
  if (target.includes(REPLACEMENT)) return "the symlink's target is not UTF-8 (it holds U+FFFD)";
  return undefined;
};

export class Checker {
  readonly #policy: Policy;
  readonly #block: number;
  readonly #maxNodes: number;
  readonly #root: Node = {
    id: 0,
    parent: undefined,
    name: "",
    kind: "directory",
    explicit: true,
  };
  readonly #children = new Map<string, Node>();
  readonly #managed: ReadonlySet<string>;
  /** Every proper directory prefix of a managed path. */
  readonly #leading: ReadonlySet<string>;
  #rootSeen = false;
  #footprint: Footprint = NO_FOOTPRINT;

  constructor(policy: Policy) {
    this.#policy = policy;
    const roomBlock = policy.room?.blockBytes ?? 0;
    this.#block = roomBlock > 0 ? roomBlock : DEFAULT_BLOCK_BYTES;
    this.#maxNodes = policy.maxNodes ?? DEFAULT_MAX_NODES;
    const managed = policy.managed ?? [];
    this.#managed = new Set(managed);
    this.#leading = new Set(managed.flatMap(prefixesOf));
  }

  get footprint(): Footprint {
    return this.#footprint;
  }

  #blocks(bytes: number) {
    return bytes <= 0 ? 0 : Math.ceil(bytes / this.#block) * this.#block;
  }

  #charge(bytes: number, inodes: number) {
    const footprint = {
      ...this.#footprint,
      bytes: this.#footprint.bytes + bytes,
      inodes: this.#footprint.inodes + inodes,
    };
    this.#footprint = footprint;
    const room = this.#policy.room;
    if (room === null || room === undefined) return;
    if (footprint.bytes > room.bytes) {
      throw new DiskFull(
        `the entries take at least ${footprint.bytes} bytes in ${this.#block}-byte blocks, more than the ${room.bytes} bytes there is room for`,
        footprint,
      );
    }
    if (room.inodes !== null && footprint.inodes > room.inodes) {
      throw new DiskFull(
        `the entries take at least ${footprint.inodes} inodes, more than the ${room.inodes} there is room for`,
        footprint,
      );
    }
  }

  #counted(entries: number, contents: number) {
    this.#footprint = {
      ...this.#footprint,
      entries: this.#footprint.entries + entries,
      contents: this.#footprint.contents + contents,
    };
  }

  #child(parent: Node, name: string) {
    return this.#children.get(`${parent.id}/${name}`);
  }

  #add(parent: Node, name: string, kind: Kind, explicit: boolean): Node {
    if (this.#children.size >= this.#maxNodes) {
      throw refused("", `more than ${this.#maxNodes} paths to check`);
    }
    const node: Node = { id: this.#children.size + 1, parent, name, kind, explicit };
    this.#children.set(`${parent.id}/${name}`, node);
    return node;
  }

  #parentOf(entry: Entry, parts: ReadonlyArray<string>): Node {
    let parent = this.#root;
    for (const part of parts.slice(0, -1)) {
      const next = this.#child(parent, part);
      if (next === undefined) {
        parent = this.#add(parent, part, "directory", false);
        this.#charge(this.#block, 1);
      } else if (next.kind !== "directory") {
        throw refused(entry.name, `the path goes through a ${next.kind}`);
      } else {
        parent = next;
      }
    }
    return parent;
  }

  #cost(entry: Entry): readonly [bytes: number, inodes: number] {
    switch (entry.kind) {
      case "directory":
        return [this.#block, 1];
      case "regular file":
        return [this.#blocks(entry.size), 1];
      case "symlink": {
        const problem = linkProblem(entry.link);
        if (problem !== undefined) throw refused(entry.name, problem);
        return [bytesOf(entry.link) > FAST_SYMLINK_BYTES ? this.#block : 0, 1];
      }
      case "hard link":
        return [0, 0];
      case "FIFO":
        return [0, 1];
    }
  }

  #managedProblem(entry: Entry): string | undefined {
    if (this.#managed.has(entry.name) && entry.kind === "directory") {
      return "alloco manages a file there, so the archive cannot make it a directory";
    }
    if (this.#leading.has(entry.name) && entry.kind !== "directory") {
      return "alloco manages a file inside it, so it must be a directory";
    }
    const above = prefixesOf(entry.name).find((prefix) => this.#managed.has(prefix));
    if (above !== undefined) return `it lies below ${above}, a file alloco manages`;
    return undefined;
  }

  #pathProblem(name: string): string | undefined {
    if (name.includes(REPLACEMENT)) return "the name is not UTF-8 (it holds U+FFFD)";
    const tooDeep = depthProblem(name);
    if (tooDeep !== undefined) return tooDeep;
    if (bytesOf(this.#policy.base) + 1 + bytesOf(name) >= PATH_MAX) {
      return `the path is longer than ${PATH_MAX - 1} bytes where it lands`;
    }
    return undefined;
  }

  /**
   * Checks `entry` after every earlier one, and says how it lands: as it is, as a hard link to
   * where its data landed under another name, or not at all (`undefined`) when it is managed or
   * links data that never lands. Every pass over an archive lands what this returns, so a check
   * and its extraction cannot disagree.
   */
  add(entry: Entry): Entry | undefined {
    if (entry.name === "") {
      if (entry.kind !== "directory") throw refused(".", "only a directory may name the root");
      if (this.#rootSeen) throw refused(".", "the path appears twice");
      this.#rootSeen = true;
      return entry;
    }
    const problem = this.#pathProblem(entry.name) ?? this.#managedProblem(entry);
    if (problem !== undefined) throw refused(entry.name, problem);
    const parts = entry.name.split("/");
    if (this.#policy.reserved?.(parts[0] ?? "") === true) {
      throw refused(entry.name, "the name is reserved for alloco's own files");
    }
    const parent = this.#parentOf(entry, parts);
    const last = parts.at(-1) ?? "";
    const existing = this.#child(parent, last);
    if (existing !== undefined) {
      if (existing.explicit) throw refused(entry.name, "the path appears twice");
      if (entry.kind !== "directory") throw refused(entry.name, "an earlier entry lies below it");
      existing.explicit = true;
      this.#counted(1, 0);
      return entry;
    }
    const target = entry.kind === "hard link" ? this.#linked(entry) : undefined;
    const [bytes, inodes] = this.#cost(entry);
    const node = this.#add(parent, last, entry.kind, true);
    this.#counted(1, entry.kind === "regular file" ? entry.size : 0);
    this.#charge(bytes, inodes);
    return this.#landing(entry, node, target);
  }

  /** The file a hard link names, which must come earlier. */
  #linked(entry: Entry): Node {
    const target = this.#fileAt(entry.link);
    if (target === undefined) throw refused(entry.name, "hard link to no earlier regular file");
    return target;
  }

  /** How `entry`, just added as `node`, lands; notes where its data lands for later links. */
  #landing(entry: Entry, node: Node, target: Node | undefined): Entry | undefined {
    const lands = !this.#managed.has(entry.name);
    if (entry.kind === "regular file") node.data = lands ? node : undefined;
    if (target === undefined) return lands ? entry : undefined;
    node.data = target.data;
    return lands && node.data !== undefined ? { ...entry, link: pathOf(node.data) } : undefined;
  }

  #lookup(parts: ReadonlyArray<string>): Node | undefined {
    let current: Node | undefined = this.#root;
    for (const part of parts) {
      current = current === undefined ? undefined : this.#child(current, part);
    }
    return current;
  }

  #fileAt(name: string): Node | undefined {
    const found = this.#lookup(name.split("/"));
    return found !== undefined &&
      found.explicit &&
      (found.kind === "regular file" || found.kind === "hard link")
      ? found
      : undefined;
  }

  finish(): Footprint {
    return this.#footprint;
  }
}

const pathOf = (node: Node): string => {
  const parts: Array<string> = [];
  for (let at: Node | undefined = node; at?.parent !== undefined; at = at.parent) {
    parts.push(at.name);
  }
  return parts.toReversed().join("/");
};

/** The proper directory prefixes of `name`: `a`, `a/b` for `a/b/c`. */
const prefixesOf = (name: string): Array<string> => {
  const prefixes: Array<string> = [];
  for (let slash = name.indexOf("/"); slash !== -1; slash = name.indexOf("/", slash + 1)) {
    prefixes.push(name.slice(0, slash));
  }
  return prefixes;
};

const paxNumber = (header: TarStream.Header, key: "uid" | "gid"): number | undefined => {
  const pax = header.pax;
  if (!Predicate.isObject(pax) || !(key in pax)) return undefined;
  const value = pax[key];
  return typeof value === "string" && /^-?\d+$/u.test(value) ? Number(value) : Number.NaN;
};

const paxKeys = (header: TarStream.Header): ReadonlyArray<string> =>
  typeof header.pax === "object" && header.pax !== null ? Object.keys(header.pax) : [];

const tarKind = (
  header: TarStream.Header,
): { readonly kind: Kind } | { readonly refusal: string } => {
  switch (header.type) {
    case "file":
      return { kind: "regular file" };
    case "directory":
      return { kind: "directory" };
    case "symlink":
      return { kind: "symlink" };
    case "link":
      return { kind: "hard link" };
    case "fifo":
      return { kind: "FIFO" };
    case "character-device":
      return { refusal: "character devices are refused" };
    case "block-device":
      return { refusal: "block devices are refused" };
    case "contiguous-file":
      return { refusal: "contiguous files are refused" };
    default:
      return { refusal: `entry type ${JSON.stringify(String(header.type))} is refused` };
  }
};

// PAX uid/gid override USTAR octal fields when owners exceed the octal field width.
export const fromTar = (header: TarStream.Header): Entry | Refused => {
  const name = clean(header.name);
  if (typeof name !== "string") return name;
  const uid = paxNumber(header, "uid") ?? header.uid;
  const gid = paxNumber(header, "gid") ?? header.gid;
  if (
    !Number.isSafeInteger(uid) ||
    !Number.isSafeInteger(gid) ||
    uid < 0 ||
    gid < 0 ||
    uid > MAX_UNIX_ID ||
    gid > MAX_UNIX_ID
  ) {
    return refused(header.name, "the owner is negative, out of range or unreadable");
  }
  if (paxKeys(header).some((key) => key.startsWith("GNU.sparse."))) {
    return refused(header.name, "sparse files are refused");
  }
  const typed = tarKind(header);
  if ("refusal" in typed) return refused(header.name, typed.refusal);
  const kind = typed.kind;
  let link = "";
  if (kind === "symlink") link = header.linkname ?? "";
  if (kind === "hard link") {
    const target = clean(header.linkname ?? "");
    if (typeof target !== "string")
      return refused(header.name, `hard link target ${target.detail}`);
    if (target === "") return refused(header.name, "a hard link may not name the root");
    link = target;
  }
  if (!Number.isSafeInteger(header.size) || header.size < 0) {
    return refused(header.name, "the size is unreadable");
  }
  if (kind !== "regular file" && header.size !== 0) {
    return refused(header.name, `a ${kind} may not hold data`);
  }
  const size = header.size;
  return {
    name,
    kind,
    mode: header.mode & MODE_BITS,
    uid,
    gid,
    size,
    link,
    mtime: header.mtime,
  };
};
