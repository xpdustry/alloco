import * as NodeFS from "node:fs";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { fsError } from "./HostErrors.ts";
import * as Native from "./Native.ts";
import { DIRECTORY, O_CLOEXEC } from "./PinnedPath.ts";

export const MAX_WALK_DEPTH = 128;
export const MAX_WALK_ENTRIES = 2_000_000;

export interface Limits {
  readonly depth: number;
  readonly entries: number;
  readonly ms: number;
}

const LIMITS: Limits = { depth: MAX_WALK_DEPTH, entries: MAX_WALK_ENTRIES, ms: 60_000 };
const BATCH = 2048;
const BLOCK_BYTES = 512;
const FILE =
  NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK | O_CLOEXEC;
const GONE = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);
const NO_PROJECT: Native.ProjectAttr = { projectId: 0, inherit: false };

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
}

export interface Visited {
  readonly type: "directory" | "file" | "symlink" | "fifo" | "other";
  readonly size: number;
  readonly uid: number;
  readonly gid: number;
  readonly nlink: number;
  readonly inode: string;
  /** On opened directories, and on regular files when `fileProjects` is set. */
  readonly project?: Native.ProjectAttr;
}

export type Visit = (path: Buffer, entry: Visited) => void;

const typeOf = (info: NodeFS.Stats): Visited["type"] => {
  if (info.isDirectory()) return "directory";
  if (info.isFile()) return "file";
  if (info.isSymbolicLink()) return "symlink";
  return info.isFIFO() ? "fifo" : "other";
};

const projectOf = (fd: number) => {
  try {
    return Native.projectOf(fd);
  } catch {
    return NO_PROJECT;
  }
};

const openEntry = (path: Buffer, flags: number): number | undefined => {
  try {
    return NodeFS.openSync(path, flags);
  } catch (error) {
    if (GONE.has(Native.codeOf(error) ?? "")) return undefined;
    throw error;
  }
};

/** `undefined` when it went away meanwhile. */
const inspect = (entry: Buffer, isDeepest: boolean, opensFiles: boolean) => {
  const info = NodeFS.lstatSync(entry, { throwIfNoEntry: false });
  if (info === undefined) return undefined;
  if (info.isDirectory()) {
    return { info, opened: isDeepest ? undefined : openEntry(entry, DIRECTORY) };
  }
  if (!opensFiles || !info.isFile()) return { info, opened: undefined };
  const opened = openEntry(entry, FILE);
  return opened === undefined ? undefined : { info, opened };
};

const below = (folder: Buffer, name: Buffer) =>
  folder.length === 0 ? name : Buffer.concat([folder, Buffer.from("/"), name]);

/** Yields between batches of entries. Returns why it stopped early, if it did. */
const walk = function* (
  root: string,
  limits: Limits,
  isLate: () => boolean,
  count: (path: Buffer, info: NodeFS.Stats, opened?: number) => void,
  options: WalkOptions | undefined,
) {
  let entries = 0;
  const enter = function* (
    dir: number,
    folder: Buffer,
    depth: number,
  ): Generator<undefined, Unmeasured | undefined> {
    const stopped = (reason: Unmeasured["reason"]) => ({ reason, path: folder.toString() });
    try {
      const names = NodeFS.readdirSync(`/proc/self/fd/${dir}`, { encoding: "buffer" });
      for (const name of names) {
        if (entries % BATCH === 0) yield;
        if (isLate()) return stopped("time");
        entries += 1;
        if (entries > limits.entries) return stopped("entries");
        const entry = Buffer.concat([Buffer.from(`/proc/self/fd/${dir}/`), name]);
        const isDeepest = depth === limits.depth;
        const found = inspect(entry, isDeepest, options?.fileProjects === true);
        if (found === undefined) continue;
        const { info, opened } = found;
        const path = below(folder, name);
        count(path, info, opened);
        if (info.isDirectory()) {
          if (isDeepest) return stopped("depth");
          const early = opened === undefined ? undefined : yield* enter(opened, path, depth + 1);
          if (early !== undefined) return early;
        } else if (opened !== undefined) NodeFS.closeSync(opened);
      }
      return undefined;
    } finally {
      NodeFS.closeSync(dir);
    }
  };
  const top = openEntry(Buffer.from(root), DIRECTORY);
  count(Buffer.alloc(0), top === undefined ? NodeFS.lstatSync(root) : NodeFS.fstatSync(top), top);
  return top === undefined ? undefined : yield* enter(top, Buffer.alloc(0), 0);
};

/**
 * Disk usage and inodes below `dir`, following no symlink and counting a file with several names
 * once. `visit` gets every name. A tree beyond the limits is `unmeasured`.
 */
export const measure = Effect.fn("Host.measureTree")(function* (
  dir: string,
  limits: Limits = LIMITS,
  visit?: Visit,
  options?: WalkOptions,
) {
  const clock = yield* Clock.Clock;
  const deadline = clock.currentTimeMillisUnsafe() + limits.ms;
  const linked = new Set<string>();
  let bytesUsed = 0;
  let inodesUsed = 0;
  const count = (path: Buffer, info: NodeFS.Stats, opened?: number) => {
    const { size, uid, gid, nlink } = info;
    const type = typeOf(info);
    const inode = `${info.dev}:${info.ino}`;
    const project = opened === undefined ? {} : { project: projectOf(opened) };
    visit?.(path, { type, size, uid, gid, nlink, inode, ...project });
    if (nlink > 1 && type !== "directory") {
      if (linked.has(inode)) return;
      linked.add(inode);
    }
    inodesUsed += 1;
    bytesUsed += info.blocks * BLOCK_BYTES;
  };
  const isLate = () => clock.currentTimeMillisUnsafe() > deadline;
  const unmeasured = yield* Effect.acquireUseRelease(
    Effect.sync(() => walk(dir, limits, isLate, count, options)),
    Effect.fnUntraced(function* (steps) {
      for (;;) {
        const step = yield* Effect.try({ try: () => steps.next(), catch: fsError("walk", dir) });
        if (step.done === true) return step.value;
        yield* Effect.yieldNow;
      }
    }),
    (steps) => Effect.sync(() => steps.return(undefined)),
  );
  const measured: Measured = {
    bytesUsed,
    inodesUsed,
    ...(unmeasured === undefined ? {} : { unmeasured }),
  };
  return measured;
});
