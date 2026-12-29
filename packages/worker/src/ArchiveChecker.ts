/** What an archive or an image may land in a volume. Symlink targets are data: nothing follows them. */
import { DiskFull, Refused, refused } from "./WorkerRefusals.ts";

export type Kind = "directory" | "regular file" | "symlink" | "hard link" | "FIFO";

export interface Entry {
  /** Relative and `/`-separated, `""` for the root. */
  readonly name: string;
  readonly kind: Kind;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly size: number;
  /** A symlink's target as it is, or the name of the entry a hard link shares. */
  readonly link: string;
  readonly mtime: Date | undefined;
}

const NAME_MAX = 255;
export const PATH_MAX = 4096;
const MAX_DEPTH = 128;
const MAX_ENTRIES = 2_000_000;
const DEFAULT_BLOCK_BYTES = 4096;

/** tar-stream and yauzl decode invalid UTF-8 to this: the entry would land under another name. */
const REPLACEMENT = "\uFFFD";

const nameProblem = (name: string): string | undefined => {
  if (name.startsWith("/")) return "absolute paths are refused";
  if (name.includes("\0")) return "a name holds a NUL byte";
  if (name.includes(REPLACEMENT)) return "the name is not UTF-8";
  const parts = name.split("/");
  if (parts.includes("..")) return '".." is refused';
  if (parts.length > MAX_DEPTH) return `the path is more than ${MAX_DEPTH} folders deep`;
  return parts.some((part) => Buffer.byteLength(part) > NAME_MAX)
    ? `a name is longer than ${NAME_MAX} bytes`
    : undefined;
};

/** `name` without its empty and `.` parts, or a refusal. */
export const clean = (name: string): string => {
  const cleaned = name.split("/").filter((part) => part !== "" && part !== ".");
  const path = cleaned.join("/");
  const problem = nameProblem(name.startsWith("/") ? name : path);
  if (problem !== undefined) throw refused(name, problem);
  return path;
};

export interface Policy {
  /** Where the entries land: each full path must fit `PATH_MAX`. */
  readonly base: string;
  readonly room?:
    | { readonly bytes: number; readonly inodes: number | null; readonly blockBytes: number }
    | null
    | undefined;
  readonly reserved?: (name: string) => boolean;
  /** Keeps the checker inside its worker's memory, folders no entry names included. */
  readonly maxEntries?: number;
  /**
   * Files alloco writes before every start. An entry there does not land, nor does a hard link to
   * its data. It may not be a folder, and what leads to it must be one.
   */
  readonly managed?: ReadonlyArray<string>;
}

interface Seen {
  readonly folder: boolean;
  /** Only the entries below it named this folder so far. */
  readonly implied: boolean;
  /** The landed name of a file's data, which a hard link shares. */
  readonly data?: string | undefined;
}

const FOLDER: Seen = { folder: true, implied: false };

/** The folders above `name`, the topmost first. */
const above = (name: string): ReadonlyArray<string> =>
  name
    .split("/")
    .slice(0, -1)
    .map((_, index, parts) => parts.slice(0, index + 1).join("/"));

export class Checker {
  readonly #policy: Policy;
  readonly #seen = new Map<string, Seen>();
  readonly #managed: ReadonlySet<string>;
  readonly #leading: ReadonlySet<string>;
  #bytes = 0;
  #inodes = 0;

  constructor(policy: Policy) {
    this.#policy = policy;
    this.#managed = new Set(policy.managed);
    this.#leading = new Set(policy.managed?.flatMap(above));
  }

  get isEmpty() {
    return this.#seen.size === 0;
  }

  #charge(bytes: number) {
    const { room } = this.#policy;
    const block = room?.blockBytes ?? DEFAULT_BLOCK_BYTES;
    this.#bytes += Math.ceil(bytes / block) * block;
    this.#inodes += 1;
    if (room === undefined || room === null) return;
    const footprint = { bytes: this.#bytes, inodes: this.#inodes };
    if (this.#bytes > room.bytes) {
      throw new DiskFull(`the entries need more than the ${room.bytes} bytes left`, footprint);
    }
    if (room.inodes !== null && this.#inodes > room.inodes) {
      throw new DiskFull(`there are more than the ${room.inodes} entries left`, footprint);
    }
  }

  #problem({ name, kind, link }: Entry): string | undefined {
    if (this.#policy.reserved?.(name) === true) return "the name is reserved for alloco";
    if (Buffer.byteLength(this.#policy.base) + 1 + Buffer.byteLength(name) >= PATH_MAX) {
      return "the path is too long where it lands";
    }
    if (this.#managed.has(name) && kind === "directory") return "alloco manages a file there";
    if (this.#leading.has(name) && kind !== "directory") return "alloco manages a file inside it";
    if (kind !== "symlink") return undefined;
    if (link === "" || Buffer.byteLength(link) >= PATH_MAX || /[\0\uFFFD]/u.test(link)) {
      return "the symlink's target is empty, too long or not UTF-8";
    }
    return undefined;
  }

  /** Every folder above `name` must be one, named so far or not. */
  #enter(name: string) {
    for (const folder of above(name)) {
      const seen = this.#seen.get(folder);
      if (seen?.folder === false || this.#managed.has(folder)) {
        throw refused(name, `${folder} is not a folder`);
      }
      if (seen !== undefined) continue;
      this.#seen.set(folder, { folder: true, implied: true });
      this.#charge(1);
    }
  }

  /** The landed name of the data `entry` shares, `undefined` when it does not land. */
  #dataOf({ name, link }: Entry) {
    const target = this.#seen.get(link);
    if (target === undefined || !("data" in target)) {
      throw refused(name, "hard link to no earlier regular file");
    }
    return target.data;
  }

  /**
   * Checks `entry` after every earlier one. Returns how it lands: as it is, as a hard link to
   * where its data landed, or not at all.
   */
  add(entry: Entry): Entry | undefined {
    const { name, kind } = entry;
    if (name === "") {
      if (kind !== "directory") throw refused(".", "only a folder can be the root");
      return entry;
    }
    const problem = nameProblem(name) ?? this.#problem(entry);
    if (problem !== undefined) throw refused(name, problem);
    this.#enter(name);
    const seen = this.#seen.get(name);
    if (seen !== undefined && !(seen.implied && kind === "directory")) {
      throw refused(name, "the path appears twice");
    }
    const { maxEntries = MAX_ENTRIES } = this.#policy;
    if (this.#seen.size >= maxEntries) throw new Refused(`more than ${maxEntries} entries`);
    const lands = !this.#managed.has(name);
    const other = { folder: false, implied: false };
    switch (kind) {
      case "directory":
        this.#seen.set(name, FOLDER);
        if (seen === undefined) this.#charge(1);
        return entry;
      case "hard link": {
        const data = this.#dataOf(entry);
        this.#seen.set(name, { ...other, data });
        return lands && data !== undefined ? { ...entry, link: data } : undefined;
      }
      case "regular file":
        this.#seen.set(name, { ...other, data: lands ? name : undefined });
        break;
      case "symlink":
      case "FIFO":
        this.#seen.set(name, other);
    }
    this.#charge(entry.size);
    return lands ? entry : undefined;
  }
}
