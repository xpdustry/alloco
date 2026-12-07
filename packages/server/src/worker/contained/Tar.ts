import * as TarStream from "tar-stream";

import { type Entry, fromTar } from "./Check.ts";
import { bytesOf } from "./Codecs.ts";
import { DiskFull, Refused } from "./Refusals.ts";

const BLOCK = 512;
/** Largest UID/GID that fits tar-stream's 6-digit octal header field (`0o777777`). */
const MAX_HEADER_OWNER = 262_143;
const PIECE = 64 * 1024;
/** Maximum bytes buffered ahead of the current entry to cover tar-stream's buffer and the next PAX header. */
const READ_AHEAD = 256 * 1024;

const typeOf = (entry: Entry): TarStream.Header["type"] => {
  switch (entry.kind) {
    case "directory":
      return "directory";
    case "regular file":
      return "file";
    case "symlink":
      return "symlink";
    case "hard link":
      return "link";
    case "FIFO":
      return "fifo";
  }
};

/** tar-stream replaces mode `0` with its default; setting `0x8000` (which it masks off) preserves mode `0`. */
const TYPE_BIT_KEEPING_ZERO_MODES = 0x8000;

export const headerOf = (entry: Entry, name: string, link: string): TarStream.Header => {
  const pax: Record<string, string> = {};
  if (entry.uid > MAX_HEADER_OWNER) pax["uid"] = String(entry.uid);
  if (entry.gid > MAX_HEADER_OWNER) pax["gid"] = String(entry.gid);
  const seconds = Math.floor((entry.mtime?.getTime() ?? 0) / 1000);
  return {
    name: entry.kind === "directory" && !name.endsWith("/") ? `${name}/` : name,
    type: typeOf(entry),
    mode: entry.mode | TYPE_BIT_KEEPING_ZERO_MODES,
    uid: Math.min(entry.uid, MAX_HEADER_OWNER),
    gid: Math.min(entry.gid, MAX_HEADER_OWNER),
    size: entry.kind === "regular file" ? entry.size : 0,
    mtime: new Date(seconds * 1000),
    linkname: entry.kind === "symlink" ? entry.link : entry.kind === "hard link" ? link : "",
    uname: "",
    gname: "",
    devmajor: 0,
    devminor: 0,
    pax: Object.keys(pax).length > 0 ? pax : null,
  };
};

/** tar-stream writes two 512-byte zero blocks at EOF with no record padding. */
export const END_BYTES = 2 * BLOCK;
const USTAR_NAME = 100;
const USTAR_PREFIX = 155;
const USTAR_LINK = 100;
const SLASH = 0x2f;

export interface PathShape {
  readonly bytes: number;
  readonly ustar: boolean;
}

export const pathShape = (name: Uint8Array): PathShape => {
  const bytes = name.byteLength;
  if (name.some((byte) => byte >= 0x80)) return { bytes, ustar: false };
  if (bytes <= USTAR_NAME) return { bytes, ustar: true };
  for (let cut = name.indexOf(SLASH); cut !== -1; cut = name.indexOf(SLASH, cut + 1)) {
    if (bytes - cut - 1 <= USTAR_NAME) return { bytes, ustar: cut <= USTAR_PREFIX };
  }
  return { bytes, ustar: false };
};

const paxRecord = (fieldBytes: number) => {
  let digits = String(fieldBytes).length;
  if (fieldBytes + digits >= 10 ** digits) digits += 1;
  return fieldBytes + digits;
};

const padded = (bytes: number) => Math.ceil(bytes / BLOCK) * BLOCK;

export interface Sized {
  readonly kind: Entry["kind"];
  readonly path: PathShape;
  readonly linkBytes: number;
  readonly size: number;
  readonly uid: number;
  readonly gid: number;
}

export const entryBytes = (entry: Sized): number => {
  const contents = entry.kind === "regular file" ? padded(entry.size) : 0;
  const owners = [entry.uid, entry.gid].filter((id) => id > MAX_HEADER_OWNER);
  if (owners.length === 0 && entry.path.ustar && entry.linkBytes <= USTAR_LINK) {
    return BLOCK + contents;
  }
  const record =
    paxRecord(" path=\n".length + entry.path.bytes) +
    (entry.linkBytes > 0 ? paxRecord(" linkpath=\n".length + entry.linkBytes) : 0) +
    owners.reduce((sum, id) => sum + paxRecord(" uid=\n".length + String(id).length), 0);
  return BLOCK + padded(record) + BLOCK + contents;
};

export interface Walked {
  readonly type: "directory" | "file" | "symlink" | "fifo" | "other";
  readonly size: number;
  readonly uid: number;
  readonly gid: number;
  readonly nlink: number;
  readonly inode: string;
}

const LINKED = 2;
const UNNAMED = 65_534;

/**
 * Tallies an upper bound on the backup archive size for a walked tree. Counts multi-link files
 * once plus one hard link per name targeting the longest path, skips sockets/devices, and maps
 * host IDs through the user-namespace `offset` (IDs below `offset` become `nobody`).
 */
export const archiveTally = (offset = 0) => {
  let total = END_BYTES;
  const seen = (id: number) => (offset === 0 ? id : id >= offset ? id - offset : UNNAMED);
  const linked = new Map<
    string,
    { readonly entry: Walked; longest: number; readonly paths: Array<number> }
  >();
  const visit = (relative: Uint8Array, entry: Walked) => {
    const name = Buffer.concat([
      Buffer.from("./"),
      relative,
      ...(entry.type === "directory" && relative.byteLength > 0 ? [Buffer.from("/")] : []),
    ]);
    const path = pathShape(name);
    const owner = { uid: seen(entry.uid), gid: seen(entry.gid) };
    switch (entry.type) {
      case "other":
        return;
      case "file":
        if (entry.nlink >= LINKED) {
          const found = linked.get(entry.inode);
          // Pack into a single number to limit memory on trees with millions of hard links.
          const packed = path.bytes * 2 + (path.ustar ? 1 : 0);
          if (found === undefined) {
            linked.set(entry.inode, { entry, longest: name.byteLength, paths: [packed] });
          } else {
            found.longest = Math.max(found.longest, name.byteLength);
            found.paths.push(packed);
          }
          return;
        }
        total += entryBytes({
          kind: "regular file",
          path,
          linkBytes: 0,
          size: entry.size,
          ...owner,
        });
        return;
      case "symlink":
        total += entryBytes({ kind: "symlink", path, linkBytes: entry.size, size: 0, ...owner });
        return;
      case "directory":
      case "fifo":
        total += entryBytes({
          kind: entry.type === "fifo" ? "FIFO" : "directory",
          path,
          linkBytes: 0,
          size: 0,
          ...owner,
        });
    }
  };
  const bytes = () => {
    let sum = total;
    for (const { entry, longest, paths } of linked.values()) {
      const owner = { uid: seen(entry.uid), gid: seen(entry.gid) };
      sum += padded(entry.size);
      for (const packed of paths) {
        const path = { bytes: Math.floor(packed / 2), ustar: packed % 2 === 1 };
        const linkBytes = paths.length === 1 ? 0 : longest;
        sum += entryBytes({ kind: "hard link", path, linkBytes, size: 0, ...owner });
      }
    }
    return sum;
  };
  return { visit, bytes };
};

const drained = (stream: {
  readonly destroyed?: boolean;
  on: (event: string, listener: () => void) => unknown;
  off?: (event: string, listener: () => void) => unknown;
  removeListener?: (event: string, listener: () => void) => unknown;
}): Promise<void> => {
  if (stream.destroyed === true) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      if (stream.off !== undefined) {
        stream.off("drain", done);
        stream.off("close", done);
      } else if (stream.removeListener !== undefined) {
        stream.removeListener("drain", done);
        stream.removeListener("close", done);
      }
      resolve();
    };
    stream.on("drain", done);
    stream.on("close", done);
  });
};

export const writeEntry = (
  pack: TarStream.Pack,
  header: TarStream.Header,
  contents?: Iterable<Uint8Array>,
): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    let failed = false;
    const sink = pack.entry(header, (error) => {
      if (error === null || error === undefined) resolve();
      else {
        failed = true;
        reject(error);
      }
    });
    // `pack.entry`'s callback and `reject(error)` below handle failures; swallow the sink's event.
    sink.on("error", () => undefined);
    const feed = async () => {
      for (const chunk of contents ?? []) {
        if (failed) return;
        if (!sink.write(chunk)) await drained(sink);
      }
      if (!failed) sink.end(undefined);
    };
    feed().catch((error: unknown) => {
      failed = true;
      sink.destroy(error instanceof Error ? error : new Error(String(error)));
      reject(error);
    });
  });

const drain = async (stream: AsyncIterable<unknown>) => {
  for await (const _ of stream) {
    // Discard unread entry bytes so tar-stream advances to the next entry.
  }
};

export interface ReadOptions {
  /** Bounds decompressed bytes allowed after the last entry to reject trailing-padding bombs. */
  readonly maxTrailingBytes?: number;
}

export const readTar = async (
  source: AsyncIterable<Uint8Array>,
  take: (entry: Entry, contents: AsyncIterable<Uint8Array>) => Promise<void>,
  options: ReadOptions = {},
): Promise<number> => {
  const extract = TarStream.extract();
  let total = 0;
  let entryEnd = 0;
  const bound =
    options.maxTrailingBytes === undefined
      ? Number.POSITIVE_INFINITY
      : options.maxTrailingBytes + READ_AHEAD;
  const feeding = (async () => {
    for await (const chunk of source) {
      for (let offset = 0; offset < chunk.byteLength; offset += PIECE) {
        const piece = chunk.subarray(offset, offset + PIECE);
        total += piece.byteLength;
        if (total - entryEnd > bound) {
          throw new Refused(`more than ${options.maxTrailingBytes} bytes follow the archive's end`);
        }
        if (extract.destroyed) return;
        if (!extract.write(piece)) await drained(extract);
      }
    }
    extract.end(undefined);
  })().catch((error: unknown) => {
    extract.destroy(error instanceof Error ? error : new Error(String(error)));
  });
  let entries = 0;
  try {
    for await (const contents of extract) {
      entries += 1;
      const header = contents.header;
      entryEnd = contents.offset + BLOCK + Math.ceil(header.size / BLOCK) * BLOCK;
      const entry = fromTar(header);
      if (entry instanceof Refused) throw entry;
      await take(entry, bytesOf(contents));
      await drain(contents);
    }
  } catch (error) {
    extract.destroy();
    await feeding;
    throw unreadable(error);
  }
  await feeding;
  return entries;
};

/** Wraps non-Refused, non-DiskFull, non-syscall errors (tar-stream, decompressor, yauzl) as `Refused`. */
export const unreadable = (error: unknown): unknown =>
  error instanceof Refused ||
  error instanceof DiskFull ||
  !(error instanceof Error) ||
  "syscall" in error
    ? error
    : new Refused(`the archive is unreadable: ${error.message}`);
