/** Reads and writes ZIP archives. The layout is PKWARE's APPNOTE. */
import * as NodeFS from "node:fs";
import * as NodeStream from "node:stream";
import * as NodeZlib from "node:zlib";

import * as Yauzl from "yauzl";

import { clean, type Entry, PATH_MAX } from "./ArchiveChecker.ts";
import { bytesOf } from "./Codecs.ts";
import { IMPLICIT_DIR, MODE_BITS, PLAIN_FILE } from "./FileModeBits.ts";
import { contentsOf, type Item } from "./SafeDirectoryTree.ts";
import type { Take } from "./Tar.ts";
import { refused } from "./WorkerRefusals.ts";

const { S_IFMT, S_IFDIR, S_IFREG, S_IFLNK, S_IFIFO } = NodeFS.constants;

const LOCAL = 0x04034b50;
const DESCRIPTOR = 0x08074b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const END_64 = 0x06064b50;
const LOCATOR_64 = 0x07064b50;

/** The name is UTF-8, and the sizes come after the data. */
const FLAGS = 0x0808;
const STORED = 0;
const DEFLATED = 8;
/** 4.5, the first to read ZIP64. */
const VERSION = 45;
const MADE_ON_UNIX = (3 << 8) | VERSION;
const DOS_DIRECTORY = 0x10;

const MAX_16 = 0xffff;
const MAX_32 = 0xffffffff;
/** Deflate can grow what it cannot shrink: past this, the compressed size may not fit 32 bits. */
const LARGE = 0xf0000000;
/** Up to here a file is deflated whole: a stream of its own costs a small file more than its data. */
const SMALL = 1024 * 1024;

const TYPES = {
  directory: S_IFDIR,
  "regular file": S_IFREG,
  symlink: S_IFLNK,
  FIFO: S_IFIFO,
} as const;

const NOTHING = Buffer.alloc(0);

/** Little-endian fields, each with its width in bytes. */
const pack = (...fields: ReadonlyArray<readonly [value: number, bytes: 2 | 4 | 8]>) => {
  const packed = Buffer.alloc(fields.reduce((sum, [, bytes]) => sum + bytes, 0));
  let at = 0;
  for (const [value, bytes] of fields) {
    if (bytes === 8) packed.writeBigUInt64LE(BigInt(value), at);
    else packed.writeUIntLE(Math.min(value, 2 ** (bytes * 8) - 1), at, bytes);
    at += bytes;
  }
  return packed;
};

/** In UTC, in steps of two seconds, from 1980 to 2107. */
const dosTime = (mtime = new Date(0)) => {
  const at = new Date(Math.min(Math.max(mtime.getTime(), Date.UTC(1980)), Date.UTC(2107, 11, 31)));
  const time = (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | (at.getUTCSeconds() >> 1);
  const date =
    ((at.getUTCFullYear() - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate();
  return [
    [time, 2],
    [date, 2],
  ] as const;
};

/** Readers take `\` as a folder separator and refuse a Windows drive. */
const checkName = (name: string) => {
  if (name.includes("\\")) {
    throw refused(name, "ZIP treats backslashes as folder separators. Use .tar.gz.");
  }
  if (/^[A-Za-z]:/u.test(name)) {
    throw refused(name, "ZIP treats names like C: as drive paths. Use .tar.gz.");
  }
};

const deflated = async function* (contents: Iterable<Buffer>, size: number) {
  if (size === 0) return;
  if (size <= SMALL) {
    yield NodeZlib.deflateRawSync(Buffer.concat([...contents]));
    return;
  }
  const deflate = NodeZlib.createDeflateRaw();
  const input = NodeStream.Readable.from(contents, { objectMode: false });
  // What fails it destroys `deflate` too, whose loop throws it.
  NodeStream.pipeline(input, deflate, () => undefined);
  yield* bytesOf(deflate);
};

interface Packed {
  readonly entry: Entry;
  readonly name: Buffer;
  readonly size: number;
  readonly method: number;
}

const packedOf = (entry: Entry): Packed => {
  const { kind } = entry;
  if (kind === "hard link") throw new Error(`${entry.name}: a zip holds no hard links`);
  checkName(entry.name);
  const size = kind === "symlink" ? Buffer.byteLength(entry.link) : entry.size;
  return {
    entry,
    name: Buffer.from(kind === "directory" ? `${entry.name}/` : entry.name),
    size,
    method: size === 0 ? STORED : DEFLATED,
  };
};

const localOf = ({ entry, name, size, method }: Packed) => {
  const large = size >= LARGE;
  const header = pack(
    [LOCAL, 4],
    [VERSION, 2],
    [FLAGS, 2],
    [method, 2],
    ...dosTime(entry.mtime),
    [0, 4],
    [large ? MAX_32 : 0, 4],
    [large ? MAX_32 : 0, 4],
    [name.length, 2],
    [large ? 20 : 0, 2],
  );
  return Buffer.concat([header, name, large ? pack([1, 2], [16, 2], [size, 8], [0, 8]) : NOTHING]);
};

/** The entry's record in the directory that ends the archive. */
const recordOf = (packed: Packed, crc: number, compressed: number, start: number) => {
  const { entry, name, size, method } = packed;
  // Only what does not fit its own field is listed, in this order.
  const wide = [size, compressed, start].filter((value) => value >= MAX_32);
  const extra =
    wide.length === 0
      ? NOTHING
      : pack([1, 2], [wide.length * 8, 2], ...wide.map((value) => [value, 8] as const));
  const folder = entry.kind === "directory" ? DOS_DIRECTORY : 0;
  const type = entry.kind === "hard link" ? 0 : TYPES[entry.kind];
  const record = pack(
    [CENTRAL, 4],
    [MADE_ON_UNIX, 2],
    [VERSION, 2],
    [FLAGS, 2],
    [method, 2],
    ...dosTime(entry.mtime),
    [crc, 4],
    [compressed, 4],
    [size, 4],
    [name.length, 2],
    [extra.length, 2],
    [0, 2],
    [0, 2],
    [0, 2],
    [(type | entry.mode) * 0x1_0000 + folder, 4],
    [start, 4],
  );
  return Buffer.concat([record, name, extra]);
};

const endOf = (count: number, size: number, start: number) => {
  const end = pack([END, 4], [0, 4], [count, 2], [count, 2], [size, 4], [start, 4], [0, 2]);
  if (count < MAX_16 && start + size < MAX_32) return end;
  const version = [
    [MADE_ON_UNIX, 2],
    [VERSION, 2],
  ] as const;
  const wide = pack(
    [END_64, 4],
    [44, 8],
    ...version,
    [0, 8],
    [count, 8],
    [count, 8],
    [size, 8],
    [start, 8],
  );
  return Buffer.concat([wide, pack([LOCATOR_64, 4], [0, 4], [start + size, 8], [1, 4]), end]);
};

/** The zip of `items`. It keeps only each entry's record, so many files take little memory. */
export const zipOf = async function* (
  items: Iterable<Item>,
  read?: (bytes: number) => void,
): AsyncGenerator<Uint8Array> {
  const records: Array<Buffer> = [];
  let offset = 0;
  const sent = (bytes: Buffer) => {
    offset += bytes.length;
    return bytes;
  };
  for (const item of items) {
    const packed = packedOf(item.entry);
    const start = offset;
    yield sent(localOf(packed));
    let crc = 0;
    const contents = function* () {
      const link = item.entry.kind === "symlink" ? [Buffer.from(item.entry.link)] : undefined;
      for (const chunk of link ?? contentsOf(item, read)) {
        crc = NodeZlib.crc32(chunk, crc);
        yield chunk;
      }
    };
    const from = offset;
    for await (const chunk of deflated(contents(), packed.size)) yield sent(chunk);
    const compressed = offset - from;
    const width = packed.size >= LARGE ? 8 : 4;
    yield sent(pack([DESCRIPTOR, 4], [crc, 4], [compressed, width], [packed.size, width]));
    records.push(recordOf(packed, crc, compressed, start));
  }
  const start = offset;
  for (const record of records) yield sent(record);
  yield endOf(records.length, offset - start, start);
};

/** Those whose attributes hold a Unix mode: Unix and macOS. */
const UNIX_MAKERS = new Set([3, 19]);

const fromZip = (member: Yauzl.Entry, name: string): Entry => {
  const unix = UNIX_MAKERS.has(member.versionMadeBy >>> 8);
  const attributes = member.externalFileAttributes;
  const mode = unix ? attributes >>> 16 : 0;
  const type = mode & S_IFMT;
  const folder = name.endsWith("/") || (!unix && (attributes & DOS_DIRECTORY) !== 0);
  const found = Object.entries(TYPES).find(([, bits]) => bits === type)?.[0];
  const kind = folder ? "directory" : type === 0 ? "regular file" : found;
  const size = member.uncompressedSize;
  if (kind !== "directory" && kind !== "regular file" && kind !== "symlink" && kind !== "FIFO") {
    throw refused(name, "special entries are refused");
  }
  if (kind === "symlink" ? size >= PATH_MAX : kind !== "regular file" && size !== 0) {
    throw refused(name, "the size makes no sense");
  }
  return {
    name: clean(name),
    kind,
    mode: unix ? mode & MODE_BITS : kind === "directory" ? IMPLICIT_DIR : PLAIN_FILE,
    uid: 0,
    gid: 0,
    size: kind === "regular file" ? size : 0,
    link: "",
    mtime: member.getLastModDate({ timezone: "UTC" }),
  };
};

export const readZip = async (fd: number, take: Take) => {
  const zip = await Yauzl.fromFdPromise(fd, {
    autoClose: false,
    lazyEntries: true,
    decodeStrings: false,
    validateEntrySizes: true,
  });
  for await (const member of zip.eachEntry()) {
    const { generalPurposeBitFlag, fileNameRaw, extraFields } = member;
    const entry = fromZip(
      member,
      Yauzl.getFileNameLowLevel(generalPurposeBitFlag, fileNameRaw, extraFields, false),
    );
    const contents = await zip.openReadStreamPromise(member);
    try {
      if (entry.kind === "symlink") {
        const target = Buffer.concat(await Array.fromAsync(bytesOf(contents)));
        await take({ ...entry, link: target.toString("utf8") }, contents);
      } else await take(entry, contents);
      // To its end, where yauzl checks the member's size.
      for await (const _ of contents);
    } finally {
      contents.destroy();
    }
  }
};
