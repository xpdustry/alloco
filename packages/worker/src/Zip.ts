/**
 * Writes ZIP archives as a stream. It keeps only each entry's record for the directory at the end,
 * so a folder of a hundred thousand files packs in little memory. Layout: PKWARE's APPNOTE.
 */
import * as NodeStream from "node:stream";
import * as NodeZlib from "node:zlib";

const LOCAL = 0x04034b50;
const DESCRIPTOR = 0x08074b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const END_64 = 0x06064b50;
const LOCATOR_64 = 0x07064b50;

const NAME_IS_UTF8 = 0x0800;
const SIZES_FOLLOW = 0x0008;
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
/** Up to here a file is packed in memory, with no stream of its own. */
const SMALL = 1024 * 1024;

export interface ZipEntry {
  readonly name: string;
  readonly directory: boolean;
  /** The Unix mode with its file type. */
  readonly mode: number;
  readonly mtime: Date;
  /** Exactly the bytes `contents` yields. */
  readonly size: number;
  readonly contents: Iterable<Uint8Array>;
}

const u16 = (value: number) => {
  const bytes = Buffer.allocUnsafe(2);
  bytes.writeUInt16LE(value);
  return bytes;
};

const u32 = (value: number) => {
  const bytes = Buffer.allocUnsafe(4);
  bytes.writeUInt32LE(value);
  return bytes;
};

const u64 = (value: number) => {
  const bytes = Buffer.allocUnsafe(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};

const capped = (value: number) => u32(Math.min(value, MAX_32));

/** DOS time and date, in UTC: two-second steps from 1980 to 2107. */
const dosTime = (at: Date) => {
  const year = at.getUTCFullYear();
  if (!(year >= 1980)) return Buffer.concat([u16(0), u16((1 << 5) | 1)]);
  if (year > 2107) return Buffer.concat([u16(0xbf7d), u16(0xff9f)]);
  return Buffer.concat([
    u16((at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | (at.getUTCSeconds() >> 1)),
    u16(((year - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate()),
  ]);
};

const extra = (id: number, data: Buffer) => Buffer.concat([u16(id), u16(data.length), data]);

/** The modification time to the second, where its 32 bits hold it. */
const unixTime = (at: Date) => {
  const seconds = Math.floor(at.getTime() / 1000);
  if (!(seconds >= -0x80000000 && seconds <= 0x7fffffff)) return Buffer.alloc(0);
  const data = Buffer.alloc(5);
  data.writeUInt8(1);
  data.writeInt32LE(seconds, 1);
  return extra(0x5455, data);
};

const deflated = async function* (contents: Iterable<Uint8Array>) {
  const deflate = NodeZlib.createDeflateRaw();
  const feeding = NodeStream.promises.pipeline(
    NodeStream.Readable.from(contents, { objectMode: false }),
    deflate,
  );
  // What fails it also ends the loop below, which throws it.
  feeding.catch(() => undefined);
  yield* deflate;
  await feeding;
};

interface Packed {
  readonly method: number;
  readonly crc: number;
  readonly compressed: number;
}

export class ZipWriter {
  #offset = 0;
  readonly #records: Array<Buffer> = [];

  *#send(bytes: Uint8Array) {
    this.#offset += bytes.byteLength;
    yield bytes;
  }

  /** The bytes of one entry. Entries are written one after another, each to its end. */
  async *entry(entry: ZipEntry): AsyncGenerator<Uint8Array, void> {
    const at = this.#offset;
    const name = Buffer.from(entry.directory ? `${entry.name}/` : entry.name, "utf8");
    if (name.length > MAX_16) throw new Error(`${entry.name}: the name is too long for a zip`);
    const packed =
      entry.size <= SMALL ? yield* this.#small(entry, name) : yield* this.#streamed(entry, name);
    // A small buffer is a slice of a shared block: kept as it is, it would keep all of that block.
    const record = recordOf(entry, name, at, packed);
    const own = Buffer.allocUnsafeSlow(record.length);
    record.copy(own);
    this.#records.push(own);
  }

  *#small(entry: ZipEntry, name: Buffer): Generator<Uint8Array, Packed> {
    const raw = Buffer.concat([...entry.contents]);
    const crc = NodeZlib.crc32(raw);
    const smaller = NodeZlib.deflateRawSync(raw);
    const method = smaller.length < raw.length ? DEFLATED : STORED;
    const data = method === DEFLATED ? smaller : raw;
    yield* this.#send(
      Buffer.concat([
        ...headOf(entry, NAME_IS_UTF8, method),
        u32(crc),
        u32(data.length),
        u32(raw.length),
        u16(name.length),
        u16(0),
        name,
      ]),
    );
    yield* this.#send(data);
    return { method, crc, compressed: data.length };
  }

  async *#streamed(entry: ZipEntry, name: Buffer): AsyncGenerator<Uint8Array, Packed> {
    const large = entry.size >= LARGE;
    const size64 = large ? extra(1, Buffer.concat([u64(entry.size), u64(0)])) : Buffer.alloc(0);
    yield* this.#send(
      Buffer.concat([
        ...headOf(entry, NAME_IS_UTF8 | SIZES_FOLLOW, DEFLATED),
        u32(0),
        u32(large ? MAX_32 : 0),
        u32(large ? MAX_32 : 0),
        u16(name.length),
        u16(size64.length),
        name,
        size64,
      ]),
    );
    let crc = 0;
    const start = this.#offset;
    const read = function* () {
      for (const chunk of entry.contents) {
        crc = NodeZlib.crc32(chunk, crc);
        yield chunk;
      }
    };
    for await (const chunk of deflated(read())) yield* this.#send(chunk);
    const compressed = this.#offset - start;
    const sized = large ? u64 : u32;
    yield* this.#send(
      Buffer.concat([u32(DESCRIPTOR), u32(crc), sized(compressed), sized(entry.size)]),
    );
    return { method: DEFLATED, crc, compressed };
  }

  /** The directory of every entry written, which ends the archive. */
  *end(): Generator<Uint8Array> {
    const start = this.#offset;
    for (const record of this.#records) yield* this.#send(record);
    const size = this.#offset - start;
    const count = this.#records.length;
    if (count >= MAX_16 || size >= MAX_32 || start >= MAX_32) {
      const at = this.#offset;
      yield* this.#send(
        Buffer.concat([
          u32(END_64),
          u64(44),
          u16(MADE_ON_UNIX),
          u16(VERSION),
          u32(0),
          u32(0),
          u64(count),
          u64(count),
          u64(size),
          u64(start),
          u32(LOCATOR_64),
          u32(0),
          u64(at),
          u32(1),
        ]),
      );
    }
    const counted = u16(Math.min(count, MAX_16));
    yield* this.#send(
      Buffer.concat([
        u32(END),
        u16(0),
        u16(0),
        counted,
        counted,
        capped(size),
        capped(start),
        u16(0),
      ]),
    );
  }
}

const headOf = (entry: ZipEntry, flags: number, method: number) => [
  u32(LOCAL),
  u16(VERSION),
  u16(flags),
  u16(method),
  dosTime(entry.mtime),
];

const recordOf = (entry: ZipEntry, name: Buffer, at: number, packed: Packed) => {
  // Only what does not fit its own field is listed, in this order.
  const wide = [entry.size, packed.compressed, at].filter((value) => value >= MAX_32);
  const extras = Buffer.concat([
    wide.length === 0 ? Buffer.alloc(0) : extra(1, Buffer.concat(wide.map(u64))),
    unixTime(entry.mtime),
  ]);
  const flags = NAME_IS_UTF8 | (entry.size <= SMALL ? 0 : SIZES_FOLLOW);
  return Buffer.concat([
    u32(CENTRAL),
    u16(MADE_ON_UNIX),
    u16(VERSION),
    u16(flags),
    u16(packed.method),
    dosTime(entry.mtime),
    u32(packed.crc),
    capped(packed.compressed),
    capped(entry.size),
    u16(name.length),
    u16(extras.length),
    u16(0),
    u16(0),
    u16(0),
    u32(((entry.mode << 16) | (entry.directory ? DOS_DIRECTORY : 0)) >>> 0),
    capped(at),
    name,
    extras,
  ]);
};
