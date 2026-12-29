/** One way to write and to read an archive, whatever its format. */
import * as NodeFS from "node:fs";
import * as NodeTimersPromises from "node:timers/promises";

import { compressed, decompressed, type Format, readFrom, sniff } from "./Codecs.ts";
import { type Item, writeAll } from "./SafeDirectoryTree.ts";
import { readTar, type Take, tarOf } from "./Tar.ts";
import type { COMPRESS_FORMATS } from "./WorkerJobs.ts";
import { DiskFull, Refused } from "./WorkerRefusals.ts";
import { readZip, zipOf } from "./Zip.ts";

const COMPRESSIONS = { "tar.gz": "gzip", "tar.xz": "xz", "tar.zst": "zstd" } as const;

/** Writes `bytes` to `fd` and to the disk, `limit` bytes at most. */
export const land = async (
  fd: number,
  bytes: AsyncIterable<Uint8Array>,
  limit: { readonly bytes: number | null; readonly passed: (bytes: number) => Error },
  stop?: AbortSignal,
) => {
  let written = 0;
  for await (const chunk of bytes) {
    // Packing can run on microtasks alone: a signal is heard only once the event loop turns.
    if (stop !== undefined) await NodeTimersPromises.setImmediate();
    stop?.throwIfAborted();
    written += chunk.byteLength;
    if (limit.bytes !== null && written > limit.bytes) throw limit.passed(limit.bytes);
    writeAll(fd, chunk);
  }
  NodeFS.fsyncSync(fd);
};

/** `read` hears how many bytes of the files were read. */
export const writeArchive = (
  fd: number,
  format: (typeof COMPRESS_FORMATS)[number],
  items: Iterable<Item>,
  maxBytes: number | null,
  stop?: AbortSignal,
  read?: (bytes: number) => void,
) => {
  const packed = format === "zip" ? zipOf(items, read) : tarOf(items, read);
  const bytes =
    format === "zip" || format === "tar" ? packed : compressed(COMPRESSIONS[format], packed);
  const passed = (most: number) =>
    new DiskFull(`the archive needs more than the ${most} bytes left`);
  return land(fd, bytes, { bytes: maxBytes, passed }, stop);
};

export const formatOf = (fd: number): Format => {
  const head = Buffer.alloc(8);
  return sniff(head.subarray(0, NodeFS.readSync(fd, head, 0, head.length, 0)));
};

/** Hands `take` each entry of the archive in `fd`, in order. `read` sees every byte of the file. */
export const readArchive = async (fd: number, take: Take, read?: (chunk: Buffer) => void) => {
  const format = formatOf(fd);
  const whole = async function* () {
    for await (const chunk of readFrom(fd)) {
      read?.(chunk);
      yield chunk;
    }
  };
  try {
    if (format === "zip") {
      // Read out of order, so `read` gets a pass of its own.
      if (read !== undefined) for await (const _ of whole());
      await readZip(fd, take);
    } else await readTar(format === "tar" ? whole() : decompressed(format, whole()), take);
  } catch (error) {
    if (!(error instanceof Error) || error instanceof Refused || error instanceof DiskFull) {
      throw error;
    }
    // The parsers and the decompressors throw plain errors, the disk ones with a code.
    throw "code" in error ? error : new Refused(`the archive is unreadable: ${error.message}`);
  }
};
