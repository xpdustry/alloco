import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { HostFsError } from "./HostErrors.ts";
import * as Native from "./Native.ts";
import * as VolumeRoots from "./VolumeRoots.ts";

export const MAX_WALK_DEPTH = 128;
export const MAX_WALK_ENTRIES = 2_000_000;
const MAX_WALK_MS = 60_000;
const BATCH = 2048;

export interface Limits {
  readonly depth: number;
  readonly entries: number;
  readonly ms: number;
  readonly batch: number;
}

const LIMITS: Limits = {
  depth: MAX_WALK_DEPTH,
  entries: MAX_WALK_ENTRIES,
  ms: MAX_WALK_MS,
  batch: BATCH,
};

const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
const DIR_FLAGS = O_RDONLY | O_DIRECTORY | O_NOFOLLOW;
const FILE_FLAGS = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
const GONE = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);
const BLOCK_BYTES = 512;
const SLASH = Buffer.from("/");

export interface Unmeasured {
  readonly reason: "depth" | "entries" | "time";
  readonly path: string;
}

export interface Measured {
  readonly bytesUsed: number;
  readonly inodesUsed: number;
  readonly unmeasured?: Unmeasured;
}

export interface WalkOptions {
  /** Also read the Linux quota project attribute on regular files. */
  readonly fileProjects?: boolean;
  /** Walks this directory only, also when it is not accepted as the volume's. */
  readonly root?: VolumeRoots.DirectoryIdentity;
}

export interface Visited {
  readonly type: "directory" | "file" | "symlink" | "fifo" | "other";
  readonly size: number;
  readonly uid: number;
  readonly gid: number;
  readonly nlink: number;
  readonly inode: string;
  readonly modifiedMs: number;
  /** On opened directories, and on regular files when `fileProjects` is set; project 0 without projects. */
  readonly project?: Native.ProjectAttr;
}

export type Visit = (path: Buffer, entry: Visited) => void;

const typeOf = (info: NodeFS.Stats): Visited["type"] =>
  info.isDirectory()
    ? "directory"
    : info.isFile()
      ? "file"
      : info.isSymbolicLink()
        ? "symlink"
        : info.isFIFO()
          ? "fifo"
          : "other";

const visitedOf = (info: NodeFS.Stats): Visited => ({
  type: typeOf(info),
  size: info.size,
  uid: info.uid,
  gid: info.gid,
  nlink: info.nlink,
  inode: `${info.dev}:${info.ino}`,
  modifiedMs: info.mtimeMs,
});

const codeOf = (error: unknown) =>
  error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : error instanceof Error
      ? error.message
      : String(error);

const failed = (operation: string, target: string) => (error: unknown) =>
  HostFsError.make({ operation, path: target, detail: codeOf(error) });

const UNASSIGNED: Native.ProjectAttr = { projectId: 0, inherit: false };

const projectOf = (fd: number) => {
  const attr = Native.projectAttrOf(fd);
  return attr.ok ? attr.value : UNASSIGNED;
};

const inDir = (fd: number, name: Buffer) =>
  Buffer.concat([Buffer.from(`/proc/self/fd/${fd}/`), name]);

const openEntry = (fd: number, name: Buffer, flags: number): number | undefined => {
  try {
    return NodeFS.openSync(inDir(fd, name), flags);
  } catch (error) {
    if (GONE.has(codeOf(error))) return undefined;
    throw error;
  }
};

interface Names {
  readonly next: () => Buffer | null;
  readonly close: () => void;
}

// Bun 1.5 reads the entire directory in opendirSync, even with bufferSize set.
// Linux dirent64 stores d_reclen at byte 16 and the NUL-terminated d_name at byte 19.
const RECORD_LENGTH = 16;
const RECORD_NAME = 19;
const DOT = Buffer.from(".");
const DOT_DOT = Buffer.from("..");

const namesIn = (fd: number): Names => {
  const block = Buffer.alloc(8192);
  const dir = NodeFS.openSync(`/proc/self/fd/${fd}`, O_RDONLY | O_DIRECTORY);
  let offset = 0;
  let end = 0;
  return {
    next: () => {
      for (;;) {
        if (offset === end) {
          const read = Native.getdents(dir, block);
          if (!read.ok) {
            if (read.errno === Native.ENOENT) return null;
            throw new Error(Native.errnoName(read.errno));
          }
          if (read.value === 0) return null;
          end = read.value;
          offset = 0;
        }
        const start = offset + RECORD_NAME;
        offset += block.readUInt16LE(offset + RECORD_LENGTH);
        const name = block.subarray(start, block.indexOf(0, start));
        if (name.equals(DOT) || name.equals(DOT_DOT)) continue;
        return Buffer.from(name);
      }
    },
    close: () => NodeFS.closeSync(dir),
  };
};

const readNames = (fd: number, limit: number): Array<Buffer> => {
  const names = namesIn(fd);
  try {
    const read: Array<Buffer> = [];
    while (read.length < limit) {
      const name = names.next();
      if (name === null) break;
      read.push(name);
    }
    return read;
  } finally {
    names.close();
  }
};

interface Stepper<A> {
  readonly step: (late: boolean) => { readonly done: A } | undefined;
  readonly close: () => void;
}

const drive = <A>(
  operation: string,
  target: string,
  start: () => Stepper<A>,
  deadlineMs = Number.POSITIVE_INFINITY,
) =>
  Effect.acquireUseRelease(
    Effect.try({ try: start, catch: failed(operation, target) }),
    (stepper) =>
      Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis;
        let late = false;
        for (;;) {
          const stepped = yield* Effect.try({
            try: () => stepper.step(late),
            catch: failed(operation, target),
          });
          if (stepped !== undefined) return stepped.done;
          yield* Effect.yieldNow;
          late = (yield* Clock.currentTimeMillis) - started > deadlineMs;
        }
      }),
    (stepper) => Effect.sync(stepper.close),
  );

interface Level {
  readonly fd: number;
  readonly name: Buffer;
  readonly path: Buffer;
  readonly names: Names;
}

const closeLevel = (level: Level) => {
  try {
    level.names.close();
  } finally {
    NodeFS.closeSync(level.fd);
  }
};

const openLevel = (fd: number, name: Buffer, path: Buffer): Level => {
  try {
    return { fd, name, path, names: namesIn(fd) };
  } catch (error) {
    NodeFS.closeSync(fd);
    throw error;
  }
};

const measuring = (
  top: number,
  limits: Limits,
  visit?: Visit,
  options?: WalkOptions,
): Stepper<Measured> => {
  let root: NodeFS.Stats;
  try {
    root = NodeFS.fstatSync(top);
  } catch (error) {
    NodeFS.closeSync(top);
    throw error;
  }
  const levels: Array<Level> = [openLevel(top, Buffer.alloc(0), Buffer.alloc(0))];
  // Track only multi-link non-directories so single-link files use no deduplication memory.
  const linked = new Set<string>();
  let bytesUsed = 0;
  let inodesUsed = 0;
  let entries = 0;
  const count = (path: Buffer, info: NodeFS.Stats, opened?: number) => {
    visit?.(path, {
      ...visitedOf(info),
      ...(opened === undefined ? {} : { project: projectOf(opened) }),
    });
    if (info.nlink > 1 && !info.isDirectory()) {
      const key = `${info.dev}:${info.ino}`;
      if (linked.has(key)) return;
      linked.add(key);
    }
    inodesUsed += 1;
    bytesUsed += info.blocks * BLOCK_BYTES;
  };
  const pathIn = (level: Level, name: Buffer) =>
    visit === undefined || level.path.byteLength === 0
      ? name
      : Buffer.concat([level.path, SLASH, name]);
  const stopped = (reason: Unmeasured["reason"]): Measured => ({
    bytesUsed,
    inodesUsed,
    unmeasured: {
      reason,
      path: levels
        .slice(1)
        .map((level) => level.name.toString())
        .join("/"),
    },
  });
  const countNonDir = (level: Level, name: Buffer, path: Buffer, info: NodeFS.Stats) => {
    if (options?.fileProjects !== true || !info.isFile()) {
      count(path, info);
      return;
    }
    const file = openEntry(level.fd, name, FILE_FLAGS);
    if (file === undefined) return;
    try {
      count(path, info, file);
    } finally {
      NodeFS.closeSync(file);
    }
  };
  count(Buffer.alloc(0), root, top);
  return {
    step: (late) => {
      if (late) return { done: stopped("time") };
      for (let handled = 0; handled < limits.batch; handled += 1) {
        const level = levels.at(-1);
        if (level === undefined) return { done: { bytesUsed, inodesUsed } };
        const name = level.names.next();
        if (name === null) {
          levels.pop();
          closeLevel(level);
          continue;
        }
        entries += 1;
        if (entries > limits.entries) return { done: stopped("entries") };
        const info = NodeFS.lstatSync(inDir(level.fd, name), { throwIfNoEntry: false });
        if (info === undefined) continue;
        const path = pathIn(level, name);
        if (!info.isDirectory()) {
          countNonDir(level, name, path, info);
          continue;
        }
        const tooDeep = levels.length > limits.depth;
        const child = tooDeep ? undefined : openEntry(level.fd, name, DIR_FLAGS);
        count(path, info, child);
        if (tooDeep) return { done: stopped("depth") };
        if (child !== undefined) levels.push(openLevel(child, name, path));
      }
      return undefined;
    },
    close: () => {
      for (const level of levels.toReversed()) closeLevel(level);
      levels.length = 0;
    },
  };
};

const openTop = (dir: string, root?: VolumeRoots.DirectoryIdentity): number | undefined => {
  let fd: number;
  try {
    fd = NodeFS.openSync(dir, DIR_FLAGS);
  } catch (error) {
    if (codeOf(error) === "ENOTDIR" || codeOf(error) === "ELOOP") return undefined;
    throw error;
  }
  const refusal = VolumeRoots.refusalOf(dir, fd, root);
  if (refusal === undefined) return fd;
  NodeFS.closeSync(fd);
  throw new Error(refusal);
};

/** Measures disk usage and inode count under `dir` via pinned `O_NOFOLLOW` handles, counting hard-linked inodes once while passing every name to `visit`. */
export const measure = Effect.fn("Host.measureTree")(function* (
  dir: string,
  limits: Limits = LIMITS,
  visit?: Visit,
  options?: WalkOptions,
) {
  const top = yield* Effect.try({
    try: () => openTop(dir, options?.root),
    catch: failed("walk", dir),
  });
  if (top === undefined) {
    const info = yield* Effect.try({
      try: () => NodeFS.lstatSync(dir),
      catch: failed("walk", dir),
    });
    visit?.(Buffer.alloc(0), visitedOf(info));
    const single: Measured = { bytesUsed: info.blocks * BLOCK_BYTES, inodesUsed: 1 };
    return single;
  }
  return yield* drive("walk", dir, () => measuring(top, limits, visit, options), limits.ms);
});

interface Emptying {
  readonly fd: number;
  readonly name: Buffer;
  pending: Array<Buffer>;
}

export type FlatName = () => string;

const flatName: FlatName = () => `.alloco-flat-${NodeCrypto.randomBytes(8).toString("hex")}`;

const TAKEN = new Set(["EEXIST", "ENOTEMPTY", "ENOTDIR", "EISDIR"]);
const FLATTEN_ATTEMPTS = 16;

const emptying = (top: number, limits: Limits, fresh: FlatName): Stepper<void> => {
  const levels: Array<Emptying> = [{ fd: top, name: Buffer.alloc(0), pending: [] }];
  const moveUp = (from: number, name: Buffer) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        NodeFS.renameSync(inDir(from, name), inDir(top, Buffer.from(fresh())));
        return;
      } catch (error) {
        if (codeOf(error) === "ENOENT") return;
        if (!TAKEN.has(codeOf(error)) || attempt === FLATTEN_ATTEMPTS) throw error;
      }
    }
  };
  const unlink = (fd: number, name: Buffer) => {
    try {
      NodeFS.unlinkSync(inDir(fd, name));
    } catch (error) {
      if (codeOf(error) !== "ENOENT") throw error;
    }
  };
  return {
    step: () => {
      for (let handled = 0; handled < limits.batch; handled += 1) {
        const level = levels.at(-1);
        if (level === undefined) return { done: undefined };
        if (level.pending.length === 0) {
          level.pending = readNames(level.fd, limits.batch);
          if (level.pending.length === 0) {
            levels.pop();
            NodeFS.closeSync(level.fd);
            const parent = levels.at(-1);
            if (parent !== undefined) NodeFS.rmdirSync(inDir(parent.fd, level.name));
            continue;
          }
        }
        const name = level.pending.shift();
        if (name === undefined) continue;
        const child = openEntry(level.fd, name, DIR_FLAGS);
        if (child === undefined) unlink(level.fd, name);
        else if (levels.length < limits.depth) levels.push({ fd: child, name, pending: [] });
        else {
          NodeFS.closeSync(child);
          moveUp(level.fd, name);
        }
      }
      return undefined;
    },
    close: () => {
      for (const level of levels) NodeFS.closeSync(level.fd);
      levels.length = 0;
    },
  };
};

/**
 * Empties and closes `top` via pinned `O_NOFOLLOW` handles, unlinking symlinks in place.
 * Directories deeper than `MAX_WALK_DEPTH` are renamed up into `top` under random names to bound
 * open file descriptors.
 */
export const clear = (
  top: number,
  target: string,
  limits: Limits = LIMITS,
  fresh: FlatName = flatName,
) =>
  drive("remove", target, () => emptying(top, limits, fresh)).pipe(
    Effect.withSpan("Host.clearTree"),
  );

/** Streams up to `limit` smallest decoded names in `order` without buffering the whole directory, stopping after `MAX_WALK_ENTRIES`. */
export const firstNames = (
  fd: number,
  target: string,
  limit: number,
  decode: (raw: Buffer) => string | undefined,
  order: (a: string, b: string) => number,
  limits: Limits = LIMITS,
) =>
  drive<{ readonly names: ReadonlyArray<string>; readonly more: boolean }>("list", target, () => {
    const names = namesIn(fd);
    const kept: Array<string> = [];
    let seen = 0;
    const keep = (name: string) => {
      if (kept.length === limit && order(name, kept[limit - 1] ?? name) >= 0) return;
      let low = 0;
      let high = kept.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (order(kept[middle] ?? name, name) <= 0) low = middle + 1;
        else high = middle;
      }
      kept.splice(low, 0, name);
      if (kept.length > limit) kept.pop();
    };
    return {
      step: () => {
        for (let handled = 0; handled < limits.batch; handled += 1) {
          const raw = names.next();
          if (raw === null) return { done: { names: kept, more: seen > limit } };
          const name = decode(raw);
          if (name === undefined) continue;
          seen += 1;
          if (seen > limits.entries) return { done: { names: kept, more: true } };
          keep(name);
        }
        return undefined;
      },
      close: names.close,
    };
  }).pipe(Effect.withSpan("Host.firstNames"));
