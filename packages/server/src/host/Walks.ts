/**
 * Bounded directory walks over untrusted trees: caps open depth (`MAX_WALK_DEPTH`), entries
 * (`MAX_WALK_ENTRIES`), and wall time (`MAX_WALK_MS`), yields between batches, and operates on raw
 * byte names so non-UTF-8 entries are handled safely. libuv opens all descriptors `O_CLOEXEC`.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { HostFsError } from "./Errors.ts";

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

const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = NodeFS.constants;
const DIR_FLAGS = O_RDONLY | O_DIRECTORY | O_NOFOLLOW;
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

export interface Visited {
  readonly type: "directory" | "file" | "symlink" | "fifo" | "other";
  readonly size: number;
  readonly uid: number;
  readonly gid: number;
  readonly nlink: number;
  readonly inode: string;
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
});

const codeOf = (error: unknown) =>
  error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : String(error);

const failed = (operation: string, target: string) => (error: unknown) =>
  HostFsError.make({ operation, path: target, detail: codeOf(error) });

const inDir = (fd: number, name: Buffer) =>
  Buffer.concat([Buffer.from(`/proc/self/fd/${fd}/`), name]);

const openChild = (fd: number, name: Buffer): number | undefined => {
  try {
    return NodeFS.openSync(inDir(fd, name), DIR_FLAGS);
  } catch (error) {
    if (GONE.has(codeOf(error))) return undefined;
    throw error;
  }
};

interface Names {
  readonly next: () => Buffer | null;
  readonly close: () => void;
}

// `opendirSync(..., { encoding: "buffer" })` yields Buffer names at runtime even though Node's TS overloads type `Dir` as string.
const namesIn = (fd: number): Names => {
  const dir: unknown = Reflect.apply(NodeFS.opendirSync, NodeFS, [
    `/proc/self/fd/${fd}`,
    { encoding: "buffer", bufferSize: 128 },
  ]);
  if (!(dir instanceof NodeFS.Dir)) throw new Error("opendir returned no directory");
  return {
    next: () => {
      const entry = dir.readSync();
      if (entry === null) return null;
      const name: unknown = entry.name;
      if (!Buffer.isBuffer(name)) throw new Error("opendir named an entry as text");
      return name;
    },
    close: () => dir.closeSync(),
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

const measuring = (top: number, limits: Limits, visit?: Visit): Stepper<Measured> => {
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
  const count = (path: Buffer, info: NodeFS.Stats) => {
    visit?.(path, visitedOf(info));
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
  count(Buffer.alloc(0), root);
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
        count(path, info);
        if (!info.isDirectory()) continue;
        if (levels.length > limits.depth) return { done: stopped("depth") };
        const child = openChild(level.fd, name);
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

const openTop = (dir: string): number | undefined => {
  try {
    return NodeFS.openSync(dir, DIR_FLAGS);
  } catch (error) {
    if (codeOf(error) === "ENOTDIR" || codeOf(error) === "ELOOP") return undefined;
    throw error;
  }
};

/** Measures disk usage and inode count under `dir` via pinned `O_NOFOLLOW` handles, counting hard-linked inodes once while passing every name to `visit`. */
export const measure = Effect.fn("Host.measureTree")(function* (
  dir: string,
  limits: Limits = LIMITS,
  visit?: Visit,
) {
  const top = yield* Effect.try({ try: () => openTop(dir), catch: failed("walk", dir) });
  if (top === undefined) {
    const info = yield* Effect.try({
      try: () => NodeFS.lstatSync(dir),
      catch: failed("walk", dir),
    });
    visit?.(Buffer.alloc(0), visitedOf(info));
    const single: Measured = { bytesUsed: info.blocks * BLOCK_BYTES, inodesUsed: 1 };
    return single;
  }
  return yield* drive("walk", dir, () => measuring(top, limits, visit), limits.ms);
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
        const child = openChild(level.fd, name);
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
