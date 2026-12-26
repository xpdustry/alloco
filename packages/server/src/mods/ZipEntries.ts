/**
 * Reads a few small entries of a zip or jar the node did not make: the end record, the central
 * directory and the named entries only. Layout: PKWARE's APPNOTE. ZIP64 archives are not read.
 */
import * as NodeZlib from "node:zlib";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

const END = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const END_SIZE = 22;
const MAX_COMMENT = 0xffff;
const MAX_DIRECTORY = 4 * 1024 * 1024;
const MAX_ENTRIES = 20_000;
const STORED = 0;
const DEFLATED = 8;
const ZIP64 = 0xffffffff;

export interface ZipEntry {
  readonly name: string;
  readonly method: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly localOffset: number;
}

export type Reader<E, R> = (offset: number, length: number) => Effect.Effect<Uint8Array, E, R>;

/** Reads a download held as chunks, copying only a range that spans two of them. */
export const chunksReader = (chunks: ReadonlyArray<Uint8Array>): Reader<never, never> => {
  const starts: Array<number> = [];
  let total = 0;
  for (const chunk of chunks) {
    starts.push(total);
    total += chunk.length;
  }
  return (offset, length) =>
    Effect.sync(() => {
      const end = Math.min(offset + length, total);
      const out = new Uint8Array(Math.max(0, end - offset));
      chunks.forEach((chunk, index) => {
        const start = starts[index] ?? 0;
        const from = Math.max(offset, start);
        const to = Math.min(end, start + chunk.length);
        if (from < to) out.set(chunk.subarray(from - start, to - start), from - offset);
      });
      return out;
    });
};

const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
const decoder = new TextDecoder();

const endRecord = (tail: Uint8Array) => {
  const view = viewOf(tail);
  for (let at = tail.length - END_SIZE; at >= 0; at--) {
    if (view.getUint32(at, true) === END) {
      return Option.some({
        entries: view.getUint16(at + 10, true),
        size: view.getUint32(at + 12, true),
        offset: view.getUint32(at + 16, true),
      });
    }
  }
  return Option.none();
};

const directoryEntries = (directory: Uint8Array, count: number): ReadonlyArray<ZipEntry> => {
  const view = viewOf(directory);
  const entries: Array<ZipEntry> = [];
  let at = 0;
  for (let index = 0; index < count && at + 46 <= directory.length; index++) {
    if (view.getUint32(at, true) !== CENTRAL) break;
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    if (at + 46 + nameLength > directory.length) break;
    entries.push({
      method: view.getUint16(at + 10, true),
      compressedSize: view.getUint32(at + 20, true),
      size: view.getUint32(at + 24, true),
      localOffset: view.getUint32(at + 42, true),
      name: decoder.decode(directory.subarray(at + 46, at + 46 + nameLength)),
    });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
};

export const entries = Effect.fnUntraced(function* <E, R>(read: Reader<E, R>, fileSize: number) {
  const tailLength = Math.min(fileSize, END_SIZE + MAX_COMMENT);
  const tail = yield* read(fileSize - tailLength, tailLength);
  const end = endRecord(tail);
  if (Option.isNone(end)) return Option.none<ReadonlyArray<ZipEntry>>();
  const { entries: count, size, offset } = end.value;
  if (offset === ZIP64 || size > MAX_DIRECTORY || count > MAX_ENTRIES) return Option.none();
  if (offset + size > fileSize) return Option.none();
  const directory = yield* read(offset, size);
  return Option.some(directoryEntries(directory, count));
});

export const contents = Effect.fnUntraced(function* <E, R>(
  read: Reader<E, R>,
  entry: ZipEntry,
  maxBytes: number,
) {
  if (entry.size > maxBytes || entry.compressedSize > maxBytes) return Option.none<Uint8Array>();
  const header = yield* read(entry.localOffset, 30);
  if (header.length < 30 || viewOf(header).getUint32(0, true) !== LOCAL) return Option.none();
  const skip = 30 + viewOf(header).getUint16(26, true) + viewOf(header).getUint16(28, true);
  const packed = yield* read(entry.localOffset + skip, entry.compressedSize);
  if (packed.length < entry.compressedSize) return Option.none();
  if (entry.method === STORED) return Option.some(packed);
  if (entry.method !== DEFLATED) return Option.none();
  return yield* Effect.try({
    try: (): Uint8Array => NodeZlib.inflateRawSync(packed, { maxOutputLength: maxBytes }),
    catch: () => "not inflatable" as const,
  }).pipe(Effect.option);
});
