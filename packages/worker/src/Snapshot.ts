/**
 * A volume's snapshot in scratch: every non-empty regular file cloned with `FICLONERANGE` (its
 * extents shared until either copy changes, so it costs no data copy), and every entry the walk
 * visited in `entries.jsonl`, ended by a line counting them. A backup takes one while the volume's
 * writers are quiet and archives it (`replay`) after they resume.
 */
import * as NodeFS from "node:fs";

import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { Entry } from "./ArchiveChecker.ts";
import { STAGED_DIR, STAGED_FILE } from "./FileModeBits.ts";
import { libc } from "./Libc.ts";
import { errnoError, type Item, readExactly } from "./SafeDirectoryTree.ts";

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, S_IFMT, S_IFREG } = NodeFS.constants;

const ENTRIES = "entries.jsonl";

/** `_IOW(0x94, 13, struct file_clone_range)` from `linux/fs.h`. */
const FICLONERANGE = 0x40_20_94_0dn;

/**
 * What `FICLONERANGE` fails with when the filesystem cannot share extents between these two files
 * (ext4, tmpfs, overlayfs, or another filesystem), rather than because the clone itself failed.
 */
const NO_REFLINK = new Set(["EOPNOTSUPP", "ENOTSUP", "EXDEV", "EINVAL", "ENOTTY", "ENOSYS"]);

class NoReflink extends Error {}

const clone = (to: number, from: number, name: string) => {
  // `struct file_clone_range { s64 src_fd; u64 src_offset, src_length, dest_offset; }`: a zero
  // length clones to the end of the source.
  const range = Buffer.alloc(32);
  range.writeBigInt64LE(BigInt(from), 0);
  const said = libc().ioctl(to, FICLONERANGE, range);
  if (said === "ok") return;
  const error = errnoError(Number(said), `${name}: clone`, "ioctl");
  throw NO_REFLINK.has(error.code) ? new NoReflink(error.message) : error;
};

const Line = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(["directory", "regular file", "symlink", "hard link", "FIFO"]),
  mode: Schema.Int,
  uid: Schema.Int,
  gid: Schema.Int,
  size: Schema.Int,
  link: Schema.String,
  mtime: Schema.NullOr(Schema.Finite),
  /** The clone holding a regular file's data, `null` when it is empty. */
  clone: Schema.NullOr(Schema.Int),
});
type Line = typeof Line.Type;
const End = Schema.Struct({ end: Schema.Int });
const decodeResult = Schema.decodeResult(Schema.fromJsonString(Schema.Union([Line, End])));
const decodeLine = (text: string) =>
  Result.getOrThrowWith(
    decodeResult(text),
    (error) => new Error(`the volume's snapshot is unreadable: ${error.message}`),
  );

type Visit = (item: Item) => Promise<void>;

const FLUSH_BYTES = 1024 * 1024;

const writeFully = (fd: number, text: string) => {
  const bytes = Buffer.from(text);
  let written = 0;
  while (written < bytes.length) written += NodeFS.writeSync(fd, bytes, written);
};

/** The lines of `fd`'s file, read a chunk at a time: a large volume's entries outgrow a string. */
const linesOf = function* (fd: number) {
  const buffer = Buffer.allocUnsafe(FLUSH_BYTES);
  let partial: Buffer = Buffer.alloc(0);
  for (;;) {
    const read = NodeFS.readSync(fd, buffer, 0, buffer.length, null);
    if (read === 0) break;
    let chunk = Buffer.concat([partial, buffer.subarray(0, read)]);
    let newline = chunk.indexOf(0x0a);
    while (newline !== -1) {
      yield chunk.toString("utf8", 0, newline);
      chunk = chunk.subarray(newline + 1);
      newline = chunk.indexOf(0x0a);
    }
    partial = Buffer.from(chunk);
  }
  if (partial.length > 0) yield partial.toString("utf8");
};

/**
 * Clones every item `produce` visits into `directory`, replacing whatever an earlier attempt left
 * there. Removes `directory` if it fails, and returns `undefined` if the filesystem cannot clone:
 * the caller archives the volume directly instead.
 */
export const snapshot = async <A>(
  directory: string,
  produce: (visit: Visit) => Promise<A>,
): Promise<A | undefined> => {
  NodeFS.rmSync(directory, { recursive: true, force: true });
  NodeFS.mkdirSync(directory, { mode: STAGED_DIR });
  let entries: number | undefined;
  try {
    entries = NodeFS.openSync(`${directory}/${ENTRIES}`, O_WRONLY | O_CREAT | O_EXCL, STAGED_FILE);
    const out = entries;
    let pending = "";
    const write = (line: string) => {
      pending += `${line}\n`;
      if (pending.length < FLUSH_BYTES) return;
      writeFully(out, pending);
      pending = "";
    };
    let clones = 0;
    let count = 0;
    const produced = await produce(async ({ entry, open }) => {
      let index: number | null = null;
      if (open !== undefined && entry.size > 0) {
        index = clones;
        const from = open();
        try {
          const to = NodeFS.openSync(
            `${directory}/${index}`,
            O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW,
            STAGED_FILE,
          );
          try {
            clone(to, from, entry.name);
          } finally {
            NodeFS.closeSync(to);
          }
        } finally {
          NodeFS.closeSync(from);
        }
        clones += 1;
      }
      const line: Line = { ...entry, mtime: entry.mtime?.getTime() ?? null, clone: index };
      write(JSON.stringify(line));
      count += 1;
    });
    write(JSON.stringify({ end: count }));
    writeFully(out, pending);
    NodeFS.fsyncSync(out);
    return produced;
  } catch (error) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
    if (error instanceof NoReflink) return undefined;
    throw error;
  } finally {
    if (entries !== undefined) NodeFS.closeSync(entries);
  }
};

/** Opens a clone only if it is still the regular file of `size` bytes the snapshot took. */
const openClone = (directory: string, index: number, line: Line) => {
  const fd = NodeFS.openSync(`${directory}/${index}`, O_RDONLY | O_NOFOLLOW);
  const stat = NodeFS.fstatSync(fd);
  if ((stat.mode & S_IFMT) !== S_IFREG || stat.size !== line.size) {
    NodeFS.closeSync(fd);
    throw new Error(`the snapshot of ${line.name} is not the file it took`);
  }
  return fd;
};

/**
 * Visits the snapshot in `directory` as its walk did, each regular file's data read from its
 * clone. Fails if the snapshot is incomplete.
 */
export const replay =
  (directory: string) =>
  async (visit: Visit): Promise<void> => {
    const fd = NodeFS.openSync(`${directory}/${ENTRIES}`, O_RDONLY | O_NOFOLLOW);
    try {
      let count = 0;
      for (const text of linesOf(fd)) {
        const line = decodeLine(text);
        if ("end" in line) {
          if (line.end !== count) break;
          return;
        }
        const { clone: index, mtime, ...rest } = line;
        const entry: Entry = { ...rest, mtime: mtime === null ? undefined : new Date(mtime) };
        await visit(
          index === null
            ? { entry }
            : {
                entry,
                contents: function* () {
                  yield* readExactly(openClone(directory, index, line), line.size, line.name);
                },
              },
        );
        count += 1;
      }
      throw new Error("the volume's snapshot is incomplete");
    } finally {
      NodeFS.closeSync(fd);
    }
  };
