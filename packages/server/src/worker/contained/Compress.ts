import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeStream from "node:stream";

import * as TarStream from "tar-stream";

import { clean, depthProblem } from "./Check.ts";
import { bytesOf, compressed } from "./Codecs.ts";
import { COMPRESS_FORMATS, type CompressJob } from "./Jobs.ts";
import { inReserved, sweep } from "./Leftovers.ts";
import { RENAME_NOREPLACE } from "./Libc.ts";
import { NEW_FILE, PERMISSIONS, SYMLINK_PERMISSIONS } from "./Modes.ts";
import { DiskFull, diskFullOf, Exists, reasonOf, Refused, refused } from "./Refusals.ts";
import { headerOf, writeEntry } from "./Tar.ts";
import { at, type Item, Root, walk } from "./Tree.ts";
import { ZipWriter } from "./Zip.ts";

const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, S_IFMT, S_IFDIR, S_IFREG, S_IFLNK, S_IFIFO } =
  NodeFS.constants;

type Format = (typeof COMPRESS_FORMATS)[number];

const isFormat = (format: string): format is Format =>
  COMPRESS_FORMATS.some((known) => known === format);

// Readers, yauzl among them, take `\` as a path separator and refuse Windows drive prefixes.
const zipNameProblem = (name: string): string | undefined => {
  if (name.includes("\\")) return "ZIP treats backslashes as folder separators. Use .tar.gz.";
  if (/^[A-Za-z]:/u.test(name)) return "ZIP treats names like C: as drive paths. Use .tar.gz.";
  return undefined;
};

interface Packer {
  readonly add: (item: Item, name: string, link: string) => Promise<void>;
  readonly finish: () => Promise<void>;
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
    finish: () => {
      pack.finalize();
      return Promise.resolve();
    },
    abort: () => pack.destroy(),
    output: compressed(bytesOf(pack), compression),
  };
};

const ZIP_TYPES = {
  directory: S_IFDIR,
  "regular file": S_IFREG,
  symlink: S_IFLNK,
  FIFO: S_IFIFO,
} as const;

const zipPacker = (): Packer => {
  const zip = new ZipWriter();
  const out = new NodeStream.PassThrough();
  // Destroyed by a failed sink, it says so to the writer below.
  out.on("error", () => undefined);
  const send = async (bytes: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) => {
    for await (const chunk of bytes) {
      if (out.destroyed) throw new Error("aborted");
      if (!out.write(chunk)) await drained(out);
    }
  };
  return {
    add: async ({ entry, contents }, name) => {
      const { kind } = entry;
      if (kind === "hard link") throw new Error(`${name}: a zip holds no hard links`);
      const link = kind === "symlink" ? Buffer.from(entry.link, "utf8") : undefined;
      const permissions = link === undefined ? entry.mode & PERMISSIONS : SYMLINK_PERMISSIONS;
      await send(
        zip.entry({
          name,
          directory: kind === "directory",
          mode: ZIP_TYPES[kind] | permissions,
          mtime: entry.mtime ?? new Date(0),
          size: link?.length ?? entry.size,
          contents: link === undefined ? (contents?.() ?? []) : [link],
        }),
      );
    },
    finish: async () => {
      await send(zip.end());
      out.end();
    },
    abort: () => void out.destroy(),
    output: bytesOf(out),
  };
};

/** Waits until `out` takes more, or no longer will. */
const drained = (out: NodeStream.PassThrough) =>
  new Promise<void>((resolve) => {
    if (out.destroyed) {
      resolve();
      return;
    }
    const settle = () => {
      out.off("drain", settle);
      out.off("close", settle);
      resolve();
    };
    out.once("drain", settle);
    out.once("close", settle);
  });

const pathsOf = (job: CompressJob) => {
  const sources = job.sources.map((path) => {
    const source = clean(path);
    if (typeof source !== "string" || source === "")
      throw new Refused("the source's path is refused");
    return source;
  });
  if (sources.length === 0) throw new Refused("there is nothing to archive");
  const archive = clean(job.archive);
  if (typeof archive !== "string" || archive === "")
    throw new Refused("the archive's path is refused");
  if (inReserved(archive)) {
    throw new Refused("the archive's name is reserved for alloco's own files");
  }
  return { sources, archive };
};

const excludedBelow = (job: CompressJob, source: string): ReadonlySet<string> => {
  const below = new Set<string>();
  for (const path of job.exclude) {
    if (path === source) throw new Refused(`${source}: managed files are excluded from archives`);
    if (path.startsWith(`${source}/`)) below.add(path.slice(source.length + 1));
  }
  return below;
};

const checkPlaces = (root: Root, sources: ReadonlyArray<string>, archive: string) => {
  for (const source of sources) {
    try {
      root.lstat(source);
    } catch (error) {
      throw new Refused(`${source} cannot be read: ${reasonOf(error)}`);
    }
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

/**
 * Packs `sources` into a root-level temp file and renames it to `archive` (`RENAME_NOREPLACE` unless
 * `job.replace` is true).
 */
export const compress = async (job: CompressJob, key: Buffer) => {
  if (!isFormat(job.format))
    throw new Refused(`${JSON.stringify(job.format)} archives are not written`);
  const { sources, archive } = pathsOf(job);
  const root = Root.open(job.volume);
  try {
    sweep(root, { key, keep: job.exclude });
    checkPlaces(root, sources, archive);
    const packed = sources.map((dir) => ({ dir, exclude: excludedBelow(job, dir) }));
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
      const bytes = await pack(root, out, job.format, packed, job.maxBytes);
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

const packerOf = (format: Format): Packer => {
  switch (format) {
    case "zip":
      return zipPacker();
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

interface Source {
  readonly dir: string;
  readonly exclude: ReadonlySet<string>;
}

/** A tar stores a file linked from several names once. A zip has no links: each name is a file. */
const linksOf = (format: Format) => {
  const names = new Map<string, string>();
  return (as: string) => (format === "zip" ? ("apart" as const) : { names, as });
};

const pack = async (
  root: Root,
  out: number,
  format: Format,
  sources: ReadonlyArray<Source>,
  maxBytes: number | null,
) => {
  const self = NodeFS.fstatSync(out, { bigint: true });
  const links = linksOf(format);
  const packer = packerOf(format);
  let firstError: unknown;
  const fail = (error: unknown) => {
    if (firstError === undefined) firstError = error;
    packer.abort();
    throw error;
  };
  const add = (base: string, item: Item) => {
    const name = item.entry.name === "" ? base : `${base}/${item.entry.name}`;
    const tooDeep = depthProblem(name);
    if (tooDeep !== undefined) throw refused(item.entry.name, tooDeep);
    const unnamed = format === "zip" ? zipNameProblem(name) : undefined;
    if (unnamed !== undefined)
      throw refused(item.entry.name === "" ? base : item.entry.name, unnamed);
    return packer.add(item, name, item.entry.link);
  };
  const walkAll = async () => {
    for (const { dir, exclude } of sources) {
      const base = dir.slice(dir.lastIndexOf("/") + 1);
      await walk(root, { dir, skip: self, exclude, links: links(base) }, (item) => add(base, item));
    }
    await packer.finish();
  };
  const walking = walkAll().catch(fail);
  const writing = writeBounded(out, packer.output, maxBytes).catch(fail);
  const [written, done] = await Promise.allSettled([writing, walking]);
  if (firstError !== undefined) throw firstError;
  if (written.status === "rejected") throw written.reason;
  if (done.status === "rejected") throw done.reason;
  return written.value;
};
