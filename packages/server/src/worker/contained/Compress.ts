import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeStream from "node:stream";

import * as TarStream from "tar-stream";
import * as Yazl from "yazl";

import { clean, depthProblem, type Entry } from "./Check.ts";
import { bytesOf, compressed } from "./Codecs.ts";
import { COMPRESS_FORMATS, type CompressJob } from "./Jobs.ts";
import { inReserved, sweep } from "./Leftovers.ts";
import { RENAME_NOREPLACE } from "./Libc.ts";
import { NEW_FILE, PERMISSIONS, SYMLINK_PERMISSIONS } from "./Modes.ts";
import { DiskFull, diskFullOf, Exists, reasonOf, Refused, refused } from "./Refusals.ts";
import { headerOf, writeEntry } from "./Tar.ts";
import { at, type Item, join, openRegular, Root, walk } from "./Tree.ts";

const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, S_IFMT, S_IFDIR, S_IFREG, S_IFLNK, S_IFIFO } =
  NodeFS.constants;

type Format = (typeof COMPRESS_FORMATS)[number];

const isFormat = (format: string): format is Format =>
  COMPRESS_FORMATS.some((known) => known === format);

// yauzl/yazl treat `\` as a path separator and yazl rejects Windows drive prefixes.
const zipNameProblem = (name: string): string | undefined => {
  if (name.includes("\\")) return "ZIP treats backslashes as folder separators. Use .tar.gz.";
  if (/^[A-Za-z]:/u.test(name)) return "ZIP treats names like C: as drive paths. Use .tar.gz.";
  return undefined;
};

interface Packer {
  readonly add: (item: Item, name: string, link: string) => Promise<void>;
  readonly finish: () => void;
  readonly abort: () => void;
  readonly output: AsyncIterable<Uint8Array>;
}

const tarPacker = (compression: "none" | "gzip" | "xz" | "zstd"): Packer => {
  const pack = TarStream.pack();
  // `pack` may be destroyed by a sink read failure before `output` starts pulling `bytesOf(pack)`.
  pack.on("error", () => undefined);
  return {
    add: ({ entry, contents }, name, link) =>
      writeEntry(pack, headerOf(entry, name, link), contents?.()),
    finish: () => pack.finalize(),
    abort: () => pack.destroy(),
    output: compressed(bytesOf(pack), compression),
  };
};

const zipPacker = (reopen: (name: string) => Iterable<Uint8Array>): Packer => {
  const zip = new Yazl.ZipFile();
  let reading: NodeStream.Readable | undefined;
  let aborted = false;
  let failed: unknown;
  const fail = (error: unknown) => {
    if (failed === undefined) failed = error;
    const err = error instanceof Error ? error : new Error(String(error));
    reading?.destroy(err);
    if (zip.outputStream instanceof NodeStream.Readable) zip.outputStream.destroy(err);
  };
  zip.on("error", fail);
  const fileOf = async (name: string, entry: Entry, contents: Iterable<Uint8Array>) => {
    if (failed !== undefined) throw failed;
    if (aborted) throw new Error("aborted");
    const stream = NodeStream.Readable.from(contents, { objectMode: false });
    reading = stream;
    let streamError: unknown;
    stream.once("error", (error) => {
      streamError = error;
      if (!aborted) fail(error);
    });
    zip.addReadStream(stream, name, {
      mtime: entry.mtime ?? new Date(0),
      mode: S_IFREG | (entry.mode & PERMISSIONS),
    });
    try {
      await NodeStream.promises.finished(stream);
    } catch (error) {
      if (aborted) throw new Error("aborted");
      const cause = streamError ?? failed ?? error;
      fail(cause);
      throw cause;
    } finally {
      if (reading === stream) reading = undefined;
    }
    if (!aborted && (streamError !== undefined || failed !== undefined)) {
      const cause = streamError ?? failed;
      fail(cause);
      throw cause;
    }
  };
  return {
    add: async ({ entry, contents }, name) => {
      if (failed !== undefined) throw failed;
      if (aborted) throw new Error("aborted");
      const mtime = entry.mtime ?? new Date(0);
      switch (entry.kind) {
        case "directory":
          zip.addEmptyDirectory(name, { mtime, mode: S_IFDIR | (entry.mode & PERMISSIONS) });
          return;
        case "symlink":
          zip.addBuffer(Buffer.from(entry.link, "utf8"), name, {
            mtime,
            mode: S_IFLNK | SYMLINK_PERMISSIONS,
            compress: false,
          });
          return;
        case "regular file":
          await fileOf(name, entry, contents?.() ?? []);
          return;
        case "hard link":
          await fileOf(name, entry, reopen(entry.link));
          return;
        case "FIFO":
          zip.addBuffer(Buffer.alloc(0), name, {
            mtime,
            mode: S_IFIFO | (entry.mode & PERMISSIONS),
            compress: false,
          });
          return;
      }
    },
    finish: () => {
      if (!aborted && failed === undefined) zip.end();
    },
    abort: () => {
      aborted = true;
      reading?.destroy();
      if (zip.outputStream instanceof NodeStream.Readable) zip.outputStream.destroy();
    },
    output: bytesOf(zip.outputStream),
  };
};

const pathsOf = (job: CompressJob) => {
  const source = clean(job.source);
  if (typeof source !== "string" || source === "")
    throw new Refused("the source's path is refused");
  const archive = clean(job.archive);
  if (typeof archive !== "string" || archive === "")
    throw new Refused("the archive's path is refused");
  if (inReserved(archive)) {
    throw new Refused("the archive's name is reserved for alloco's own files");
  }
  return { source, archive };
};

const excludedBelow = (job: CompressJob, source: string): ReadonlySet<string> => {
  const below = new Set<string>();
  for (const path of job.exclude) {
    if (path === source) throw new Refused(`${source}: managed files are excluded from archives`);
    if (path.startsWith(`${source}/`)) below.add(path.slice(source.length + 1));
  }
  return below;
};

const checkPlaces = (root: Root, source: string, archive: string) => {
  try {
    root.lstat(source);
  } catch (error) {
    throw new Refused(`${source} cannot be read: ${reasonOf(error)}`);
  }
  const there = root.lstatIfAny(archive);
  if (there !== undefined && (Number(there.mode) & S_IFMT) === S_IFDIR) {
    throw new Refused(`${archive} is a directory`);
  }
  const slash = archive.lastIndexOf("/");
  const dir = slash === -1 ? "" : archive.slice(0, slash);
  const parent = root.lstatIfAny(dir);
  if (parent === undefined || (Number(parent.mode) & S_IFMT) !== S_IFDIR) {
    throw new Refused("the archive's directory is not a directory");
  }
  for (const writes of new Set([dir, ""])) {
    if (!root.writable(writes))
      throw new Refused(`${writes === "" ? "the volume" : writes} is not writable`);
  }
};

/** Packs `source` into a root-level temp file and renames it to `archive` (`RENAME_NOREPLACE` unless `job.replace` is true). */
export const compress = async (job: CompressJob, key: Buffer) => {
  if (!isFormat(job.format))
    throw new Refused(`${JSON.stringify(job.format)} archives are not written`);
  const { source, archive } = pathsOf(job);
  const root = Root.open(job.volume);
  try {
    sweep(root, { key, keep: job.exclude });
    checkPlaces(root, source, archive);
    if (!job.replace && root.lstatIfAny(archive) !== undefined) throw alreadyThere(archive);
    const temporary = `.alloco-pack-${NodeCrypto.randomBytes(8).toString("hex")}.tmp`;
    let out: number;
    try {
      out = root.withParent(temporary, (parentFd, base) =>
        NodeFS.openSync(at(parentFd, base), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, NEW_FILE),
      );
    } catch (error) {
      throw diskFullOf(archive, error);
    }
    try {
      const bytes = await pack(
        root,
        out,
        job.format,
        source,
        job.maxBytes,
        excludedBelow(job, source),
      );
      NodeFS.closeSync(out);
      root.rename(temporary, archive, job.replace ? 0 : RENAME_NOREPLACE);
      return { bytes };
    } catch (error) {
      try {
        NodeFS.closeSync(out);
      } catch {
        // Already closed: the rename failed.
      }
      root.removeAll(temporary);
      throw isExists(error) ? alreadyThere(archive) : diskFullOf(archive, error);
    }
  } finally {
    root.close();
  }
};

const alreadyThere = (archive: string) => new Exists(`${archive} already exists`, 1);

const isExists = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "EEXIST";

const writeBounded = async (
  fd: number,
  output: AsyncIterable<Uint8Array>,
  maxBytes: number | null,
) => {
  let written = 0;
  for await (const chunk of output) {
    if (maxBytes !== null && written + chunk.byteLength > maxBytes) {
      throw new DiskFull(`the archive grows past the ${maxBytes} bytes there is room for`, {
        entries: 0,
        bytes: written + chunk.byteLength,
        inodes: 0,
        contents: 0,
      });
    }
    let offset = 0;
    while (offset < chunk.byteLength) {
      offset += NodeFS.writeSync(fd, chunk, offset, chunk.byteLength - offset);
    }
    written += chunk.byteLength;
  }
  NodeFS.fsyncSync(fd);
  return written;
};

const reopened = function* (root: Root, rel: string): Generator<Uint8Array> {
  const fd = openRegular(root, rel);
  if (fd === undefined) throw new Error(`${rel} changed while it was read`);
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const read = NodeFS.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) return;
      yield Buffer.from(buffer.subarray(0, read));
    }
  } finally {
    NodeFS.closeSync(fd);
  }
};

const packerOf = (format: Format, root: Root, source: string): Packer => {
  switch (format) {
    case "zip":
      return zipPacker((name) => reopened(root, join(source, name)));
    case "tar":
      return tarPacker("none");
    case "tar.gz":
      return tarPacker("gzip");
    case "tar.xz":
      return tarPacker("xz");
    case "tar.zst":
      return tarPacker("zstd");
  }
};

const pack = async (
  root: Root,
  out: number,
  format: Format,
  source: string,
  maxBytes: number | null,
  exclude: ReadonlySet<string>,
) => {
  const self = NodeFS.fstatSync(out, { bigint: true });
  const packer = packerOf(format, root, source);
  const base = source.slice(source.lastIndexOf("/") + 1);
  let firstError: unknown;
  const fail = (error: unknown) => {
    if (firstError === undefined) firstError = error;
    packer.abort();
    throw error;
  };
  const walking = walk(root, { dir: source, skip: self, exclude }, (item) => {
    const name = item.entry.name === "" ? base : `${base}/${item.entry.name}`;
    const tooDeep = depthProblem(name);
    if (tooDeep !== undefined) throw refused(item.entry.name, tooDeep);
    const unnamed = format === "zip" ? zipNameProblem(name) : undefined;
    if (unnamed !== undefined)
      throw refused(item.entry.name === "" ? base : item.entry.name, unnamed);
    return packer.add(
      item,
      name,
      item.entry.kind === "hard link" ? `${base}/${item.entry.link}` : "",
    );
  })
    .then(() => packer.finish())
    .catch(fail);
  const writing = writeBounded(out, packer.output, maxBytes).catch(fail);
  const [written, walked] = await Promise.allSettled([writing, walking]);
  if (firstError !== undefined) throw firstError;
  if (written.status === "rejected") throw written.reason;
  if (walked.status === "rejected") throw walked.reason;
  return written.value;
};
