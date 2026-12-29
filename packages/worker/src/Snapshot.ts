/**
 * A volume's snapshot in scratch: each regular file cloned, sharing its blocks until either copy
 * changes, and the entries in `entries.jsonl`, ended by a line that counts them. A backup takes one
 * while the volume's writers are paused and archives it once they run again. The worker has no
 * right to give the clones their owners, so the owners are only in the list.
 */
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { STAGED_DIR, STAGED_FILE } from "./FileModeBits.ts";
import { ioctl } from "./Libc.ts";
import { CREATE_FILE, type Item, READ_FILE, writeAll } from "./SafeDirectoryTree.ts";
import { errnoCode, onEntry } from "./WorkerRefusals.ts";

const listOf = (directory: string) => `${directory}/entries.jsonl`;

/** `_IOW(0x94, 9, int)` from `linux/fs.h`. */
const FICLONE = 0x40_04_94_09n;
/** What `FICLONE` fails with where files cannot share blocks: ext4, tmpfs, another filesystem. */
const NO_CLONES = new Set(["EOPNOTSUPP", "ENOTSUP", "EXDEV", "EINVAL", "ENOTTY", "ENOSYS"]);

const Line = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(["directory", "regular file", "symlink", "hard link", "FIFO"]),
  mode: Schema.Int,
  uid: Schema.Int,
  gid: Schema.Int,
  size: Schema.Int,
  link: Schema.String,
  mtime: Schema.NullOr(Schema.Finite),
  /** The clone with a regular file's data, `null` when it is empty. */
  clone: Schema.NullOr(Schema.Int),
});
const End = Schema.Struct({ end: Schema.Int });
const decodeLine = Schema.decodeResult(Schema.fromJsonString(Schema.Union([Line, End])));

const FLUSH_CHARS = 1024 * 1024;

const cloneOf = (item: Item, path: string) => {
  const from = item.open();
  try {
    const to = NodeFS.openSync(path, CREATE_FILE, STAGED_FILE);
    try {
      ioctl(to, FICLONE, from);
    } finally {
      NodeFS.closeSync(to);
    }
  } finally {
    NodeFS.closeSync(from);
  }
};

/** Whether the filesystem could clone `items` into `directory`. Leaves nothing there if not. */
export const snapshot = (directory: string, items: Iterable<Item>): boolean => {
  NodeFS.rmSync(directory, { recursive: true, force: true });
  NodeFS.mkdirSync(directory, { mode: STAGED_DIR });
  const list = NodeFS.openSync(listOf(directory), CREATE_FILE, STAGED_FILE);
  try {
    let lines = "";
    let count = 0;
    for (const item of items) {
      const { entry } = item;
      const clone = entry.kind === "regular file" && entry.size > 0 ? count : null;
      if (clone !== null) onEntry(entry.name, () => cloneOf(item, `${directory}/${clone}`));
      const line: typeof Line.Type = { ...entry, mtime: entry.mtime?.getTime() ?? null, clone };
      lines += `${JSON.stringify(line)}\n`;
      count += 1;
      if (lines.length < FLUSH_CHARS) continue;
      writeAll(list, Buffer.from(lines));
      lines = "";
    }
    writeAll(list, Buffer.from(`${lines}${JSON.stringify({ end: count })}\n`));
    return true;
  } catch (error) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
    if (NO_CLONES.has(errnoCode(error) ?? "")) return false;
    throw error;
  } finally {
    NodeFS.closeSync(list);
  }
};

const openClone = (path: string, name: string, size: number) => {
  const fd = NodeFS.openSync(path, READ_FILE);
  const stat = NodeFS.fstatSync(fd);
  if (stat.isFile() && stat.size === size) return fd;
  NodeFS.closeSync(fd);
  throw new Error(`the snapshot of ${name} is not the file it took`);
};

/** The items a snapshot took. Fails if it is incomplete. */
export const replay = async function* (directory: string): AsyncGenerator<Item> {
  const input = NodeFS.createReadStream(listOf(directory));
  let count = 0;
  for await (const text of NodeReadline.createInterface({ input })) {
    const line = Result.getOrThrowWith(
      decodeLine(text),
      (error) => new Error(`the volume's snapshot is unreadable: ${error.message}`),
    );
    if ("end" in line) {
      if (line.end === count) return;
      break;
    }
    const { clone, mtime, ...entry } = line;
    yield {
      entry: { ...entry, mtime: mtime === null ? undefined : new Date(mtime) },
      open: () => openClone(`${directory}/${clone}`, entry.name, entry.size),
    };
    count += 1;
  }
  throw new Error("the volume's snapshot is incomplete");
};
