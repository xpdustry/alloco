/**
 * Unpacks tar (plain/gzip/bzip2/xz/zstd) or zip archives for Files into a root-level staging
 * directory, then merges into the destination all-or-nothing, unless its process is killed.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeProcess from "node:process";

import * as Yauzl from "yauzl";

import { Checker, clean, type Entry, PATH_MAX, type Policy } from "./ArchiveChecker.ts";
import { decompressed, readDigesting, readFrom, sniff } from "./Codecs.ts";
import {
  IMPLICIT_DIR,
  PERMISSIONS,
  PLAIN_FILE,
  SETGID,
  SETUID,
  STAGED_DIR,
  STICKY,
} from "./FileModeBits.ts";
import {
  EXTRACT_PREFIX,
  inReserved,
  isReserved,
  mergingOf,
  type Rename,
  setAside,
  sweep,
  UNRESTORED_PREFIX,
} from "./Leftovers.ts";
import { RENAME_EXCHANGE, RENAME_NOREPLACE } from "./Libc.ts";
import { type Contents, fdPath, join, openRegular, Root, Writer } from "./SafeDirectoryTree.ts";
import { readTar, unreadable } from "./Tar.ts";
import type { ExtractJob } from "./WorkerJobs.ts";
import {
  diskFullOf,
  Exists,
  type Footprint,
  isNoSpace,
  reasonOf,
  Refused,
  refused,
  withFootprint,
} from "./WorkerRefusals.ts";

const { S_IFMT, S_IFDIR, S_IFREG, S_IFLNK, S_IFIFO } = NodeFS.constants;

// Cap trailing zero/padding bytes after tar EOF (GNU tar default record is 10 KiB; `-b 2048` is 1 MiB).
export const MAX_TRAILING_BYTES = 1024 * 1024;
// ZIP versionMadeBy high byte: 3 = Unix, 19 = macOS (carry Unix mode bits).
const ZIP_UNIX_CREATORS = new Set([3, 19]);
const MSDOS_DIRECTORY = 0x10;

type Land = (entry: Entry, contents: Contents) => Promise<void>;

export const formatOf = (fd: number) => {
  const head = Buffer.alloc(8);
  return sniff(head.subarray(0, NodeFS.readSync(fd, head, 0, head.length, 0)));
};

export const readArchive = async (
  fd: number,
  take: Land,
  options?: {
    readonly format?: ReturnType<typeof formatOf>;
    readonly digest?: NodeCrypto.Hash;
  },
) => {
  const format = options?.format ?? formatOf(fd);
  if (format === "zip") {
    if (options?.digest !== undefined) {
      // A zip is read out of order, so it is digested in a read of its own.
      for await (const _ of readDigesting(fd, options.digest)) {
        // Read through for the digest only.
      }
    }
    await readZip(fd, take);
  } else {
    const raw = options?.digest !== undefined ? readDigesting(fd, options.digest) : readFrom(fd);
    await readTar(decompressed(raw, format), take, { maxTrailingBytes: MAX_TRAILING_BYTES });
  }
};

const unixMode = (zipEntry: Yauzl.Entry) => (zipEntry.externalFileAttributes >>> 16) & 0xffff;

const zipKind = (member: Yauzl.Entry, name: string): Entry["kind"] | Refused => {
  const fromUnix = ZIP_UNIX_CREATORS.has(member.versionMadeBy >>> 8);
  const type = fromUnix ? unixMode(member) & S_IFMT : 0;
  if (type === S_IFLNK) return "symlink";
  if (type === S_IFIFO) return "FIFO";
  if (name.endsWith("/") || type === S_IFDIR) return "directory";
  if (!fromUnix && (member.externalFileAttributes & MSDOS_DIRECTORY) !== 0) return "directory";
  if (type === 0 || type === S_IFREG) return "regular file";
  return refused(name, "special entries are refused");
};

const zipEntry = (member: Yauzl.Entry, name: string): Entry | Refused => {
  const cleaned = clean(name);
  if (typeof cleaned !== "string") return cleaned;
  const kind = zipKind(member, name);
  if (kind instanceof Refused) return kind;
  const fromUnix = ZIP_UNIX_CREATORS.has(member.versionMadeBy >>> 8);
  const mode = fromUnix
    ? unixMode(member) & (PERMISSIONS | SETUID | SETGID | STICKY)
    : kind === "directory"
      ? IMPLICIT_DIR
      : PLAIN_FILE;
  const size = member.uncompressedSize;
  const entry = {
    name: cleaned,
    kind,
    mode,
    uid: 0,
    gid: 0,
    size: 0,
    link: "",
    mtime: member.getLastModDate({ timezone: "UTC" }),
  };
  switch (kind) {
    case "symlink":
      return size >= PATH_MAX
        ? refused(name, `the symlink's target is longer than ${PATH_MAX - 1} bytes`)
        : entry;
    case "directory":
      return size === 0 ? entry : refused(name, "the directory holds data");
    case "FIFO":
      return size === 0 ? entry : refused(name, "the FIFO holds data");
    case "regular file":
    case "hard link":
      return Number.isSafeInteger(size)
        ? { ...entry, size }
        : refused(name, "the size is too large");
  }
};

const readAll = async (stream: AsyncIterable<Uint8Array>, limit: number) => {
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.byteLength;
    if (total > limit) break;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
};

/** Reads a zip's members in order, handing each to `take` with its contents. */
const readZip = async (fd: number, take: Land) => {
  const zip = await Yauzl.fromFdPromise(fd, {
    autoClose: false,
    lazyEntries: true,
    decodeStrings: false,
    validateEntrySizes: true,
  });
  for await (const member of zip.eachEntry()) {
    const name = Yauzl.getFileNameLowLevel(
      member.generalPurposeBitFlag,
      member.fileNameRaw,
      member.extraFields,
      false,
    );
    const found = zipEntry(member, name);
    if (found instanceof Refused) throw found;
    const contents = await zip.openReadStreamPromise(member);
    try {
      const entry =
        found.kind === "symlink" ? { ...found, link: await readAll(contents, PATH_MAX) } : found;
      await take(entry, entry.kind === "symlink" ? [] : contents);
      for await (const _ of contents) {
        // Read to its end: yauzl checks the member's size only there.
      }
    } finally {
      contents.destroy();
    }
  }
};

export const extract = async (job: ExtractJob) => {
  if (!job.staging.startsWith(EXTRACT_PREFIX) || job.staging.includes("/")) {
    throw new Error(`the job needs a staging name starting with ${EXTRACT_PREFIX}`);
  }
  const archive = clean(job.archive);
  if (typeof archive !== "string" || archive === "")
    throw new Refused("the archive's path is refused");
  const into = clean(job.into);
  if (typeof into !== "string") throw into;
  if (inReserved(into))
    throw new Refused("this destination is reserved for alloco. Choose another folder.");
  const root = Root.open(job.volume);
  try {
    sweep(root, job.exclude);
    let fd: number | undefined;
    try {
      fd = openRegular(root, archive);
    } catch (error) {
      throw new Refused(`the archive cannot be opened: ${reasonOf(error)}`);
    }
    if (fd === undefined) throw new Refused("the archive is not a regular file");
    try {
      return await unpack(root, fd, into, job);
    } finally {
      NodeFS.closeSync(fd);
    }
  } finally {
    root.close();
  }
};

const unpack = async (root: Root, fd: number, into: string, job: ExtractJob) => {
  const target = root.lstatIfAny(into);
  if (target === undefined || (Number(target.mode) & S_IFMT) !== S_IFDIR) {
    throw new Refused("the destination is not a directory");
  }
  writable(root, into);
  writable(root, "");
  const format = formatOf(fd);
  const policy: Policy = {
    base: join(job.volume, into),
    room: job.room,
    ...(into === "" ? { reserved: isReserved } : {}),
  };
  try {
    root.mkdir(job.staging, STAGED_DIR);
  } catch (error) {
    throw diskFullOf(job.staging, error);
  }
  const writer = new Writer(root, { prefix: job.staging, shared: job.shared, ownerAccess: true });
  const checker = new Checker(policy);
  let keepStaging = false;
  let footprint: Footprint;
  try {
    try {
      await readArchive(
        fd,
        async (entry, contents) => {
          const landing = checker.add(entry);
          if (landing !== undefined) await writer.write(landing, contents);
        },
        { format },
      );
    } catch (error) {
      throw unreadable(error);
    }
    footprint = checker.finish();
    if (footprint.entries === 0) throw new Refused("the archive is empty");
    writer.finish();
    leaveAlone(root, job.staging, into, job.exclude);
    const merged = mergeInto(root, job.staging, into, { replace: job.replace });
    if (merged !== undefined) {
      keepStaging = merged.kept;
      throw merged.error;
    }
  } catch (error) {
    try {
      if (!keepStaging) root.removeAll(job.staging);
    } catch {
      // The next job's sweep removes the staging; the first failure is what the job reports.
    }
    throw withFootprint(error, checker.footprint);
  }
  root.removeAll(job.staging);
  return { footprint };
};

const leaveAlone = (root: Root, staging: string, into: string, exclude: ReadonlyArray<string>) => {
  for (const path of exclude) {
    if (into !== "" && !path.startsWith(`${into}/`)) continue;
    const parts = (into === "" ? path : path.slice(into.length + 1)).split("/");
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const staged = join(staging, parts.slice(0, depth).join("/"));
      const found = root.lstatIfAny(staged);
      if (found === undefined) break;
      if (depth < parts.length && isDir(found)) continue;
      root.removeAll(staged);
      break;
    }
  }
};

const writable = (root: Root, dir: string) => {
  if (!root.writable(dir)) throw new Refused(`${dir === "" ? "the volume" : dir} is not writable`);
};

const isDir = (stat: NodeFS.BigIntStats) => (Number(stat.mode) & S_IFMT) === S_IFDIR;

interface Move {
  readonly child: string;
  readonly swap: boolean;
}

const flagsOf = (move: Move) => (move.swap ? RENAME_EXCHANGE : RENAME_NOREPLACE);

// Pre-check directory/non-directory conflicts and sticky-bit ownership before moving anything.
const planMerge = (root: Root, staging: string, into: string): ReadonlyArray<Move> => {
  const uid = BigInt(NodeProcess.geteuid?.() ?? 0);
  const moves: Array<Move> = [];
  const visit = (rel: string) => {
    const target = join(into, rel);
    writable(root, target);
    const dir = root.lstat(target);
    const guarded = (Number(dir.mode) & STICKY) !== 0 && dir.uid !== uid && uid !== 0n;
    const names = root.withDir(join(staging, rel), (fd) =>
      NodeFS.readdirSync(fdPath(fd)).toSorted(),
    );
    for (const name of names) {
      const child = join(rel, name);
      const there = root.lstatIfAny(join(into, child));
      if (there === undefined) {
        moves.push({ child, swap: false });
        continue;
      }
      const stagedDir = isDir(root.lstat(join(staging, child)));
      if (stagedDir && isDir(there)) {
        visit(child);
      } else if (isDir(there)) {
        throw refused(child, "a directory is already there");
      } else if (guarded && there.uid !== uid) {
        throw refused(child, "another user's entry is there, in a sticky directory");
      } else {
        moves.push({ child, swap: true });
      }
    }
  };
  visit("");
  return moves;
};

const alreadyThere = (into: string, swaps: number) =>
  new Exists(
    `${swaps} ${swaps === 1 ? "entry" : "entries"} of the archive already ${swaps === 1 ? "exists" : "exist"} in ${into === "" ? "the volume" : into}`,
    swaps,
  );

const replacing = (root: Root, staging: string, into: string) => {
  try {
    return Math.max(1, planMerge(root, staging, into).filter((move) => move.swap).length);
  } catch {
    return 1;
  }
};

const isExists = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "EEXIST";

export interface Stopped {
  readonly error: unknown;
  readonly kept: boolean;
}

interface Merge {
  readonly root: Root;
  readonly staging: string;
  /** `staging` under the name it has during the merge. */
  readonly merging: string;
  readonly into: string;
  readonly replace: boolean;
  readonly rename: Rename;
}

const syncRoot = (root: Root) => {
  const fd = NodeFS.openSync(fdPath(root.fd), NodeFS.constants.O_RDONLY);
  try {
    durable.sync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
};

export const durable = { sync: (fd: number) => NodeFS.fsyncSync(fd) };

/** Gives the staging back its first name once it holds no original anyone needs. */
const release = ({ root, staging, merging, rename }: Merge) => {
  if (merging === staging) return;
  try {
    rename(merging, staging, RENAME_NOREPLACE);
  } catch {
    root.removeAll(merging);
  }
};

/** Moves every done move back, last first. Returns those that failed. */
const undo = ({ merging, into, rename }: Merge, done: ReadonlyArray<Move>) => {
  const stuck: Array<string> = [];
  let keepsOriginals = false;
  for (const move of done.toReversed()) {
    try {
      rename(join(into, move.child), join(merging, move.child), flagsOf(move));
    } catch (error) {
      stuck.push(`${move.child} (${reasonOf(error)})`);
      keepsOriginals ||= move.swap;
    }
  }
  return { stuck, keepsOriginals };
};

const stoppedAt = (
  merge: Merge,
  done: ReadonlyArray<Move>,
  move: Move,
  error: unknown,
): Stopped => {
  const { root, staging, merging, into, rename } = merge;
  const { stuck, keepsOriginals } = undo(merge, done);
  const why = `${move.child}: ${reasonOf(error)}`;
  if (stuck.length === 0) {
    release(merge);
    if (isNoSpace(error)) return { kept: false, error: diskFullOf(move.child, error) };
    if (!merge.replace && isExists(error)) {
      return { kept: false, error: alreadyThere(into, replacing(root, staging, into)) };
    }
    return {
      kept: false,
      error: new Error(
        `${why}: the destination changed during extraction. No archive contents were saved`,
      ),
    };
  }
  if (!keepsOriginals) {
    release(merge);
    return {
      kept: false,
      error: new Error(
        `${why}: extraction failed and could not take back ${stuck.join(", ")}. Existing items are as they were`,
      ),
    };
  }
  let where = `${merging}. The next file change on this volume moves them to a folder whose name starts with ${UNRESTORED_PREFIX}`;
  try {
    where = setAside(merging, rename);
  } catch {
    // The next job's sweep moves the folder; the first failure is what this job reports.
  }
  return {
    kept: true,
    error: new Error(
      `${why}: extraction failed and could not restore ${stuck.join(", ")}. The original items are in ${where}`,
    ),
  };
};

/**
 * Merges `staging` into `into` all-or-nothing: a failure moves everything back. A merge that
 * replaces something first renames `staging`, durably, to the name that says it may hold originals,
 * so whatever kills it, no sweep deletes them. Without `replace`, any conflict is refused first.
 */
export const mergeInto = (
  root: Root,
  staging: string,
  into: string,
  options: { readonly replace: boolean; readonly rename?: Rename },
): Stopped | undefined => {
  const moves = planMerge(root, staging, into);
  const swaps = moves.filter((move) => move.swap).length;
  if (!options.replace && swaps > 0) return { kept: false, error: alreadyThere(into, swaps) };
  const merge: Merge = {
    root,
    staging,
    merging: swaps > 0 ? mergingOf(staging) : staging,
    into,
    replace: options.replace,
    rename: options.rename ?? ((from, to, flags) => root.rename(from, to, flags)),
  };
  const { merging } = merge;
  if (merging !== staging) {
    try {
      merge.rename(staging, merging, RENAME_NOREPLACE);
    } catch (error) {
      return { kept: false, error: diskFullOf(merging, error) };
    }
    try {
      syncRoot(root);
    } catch (error) {
      release(merge);
      return { kept: false, error: diskFullOf(merging, error) };
    }
  }
  const done: Array<Move> = [];
  for (const move of moves) {
    try {
      merge.rename(join(merging, move.child), join(into, move.child), flagsOf(move));
      done.push(move);
    } catch (error) {
      return stoppedAt(merge, done, move, error);
    }
  }
  release(merge);
  return undefined;
};
