import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Order from "effect/Order";
import type * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import { failedAs } from "../EngineErrors.ts";
import type { LogOptions, OutputChunk, RawChunk } from "../EngineTypes.ts";
import * as JsonFile from "./JsonFile.ts";

const SEGMENT_BYTES = 10 * 1024 * 1024;
const SEGMENTS = 3;
const READ_BYTES = 1024 * 1024;
const PIECE_BYTES = 32 * 1024;
const NEWLINE = 10;
const FULL = 70;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const HEADER = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z std(?<stream>out|err) (?<tag>[FP]) /u;
const HEADER_BYTES = "2026-01-01T00:00:00.000Z stdout F ".length;
const TAG_AT = HEADER_BYTES - 2;

/** `chunk` as the records of the CRI log format: `F` ends a line, `P` is a part of one. */
export const recordsOf = (at: string, { stream, chunk }: OutputChunk): Uint8Array => {
  const newline = Uint8Array.of(NEWLINE);
  const pieces: Array<Uint8Array> = [];
  let from = 0;
  while (from < chunk.length) {
    const end = chunk.indexOf(NEWLINE, from);
    const isLine = end !== -1 && end - from <= PIECE_BYTES;
    const to = isLine ? end : Math.min(chunk.length, from + PIECE_BYTES);
    const header = encoder.encode(`${at} ${stream} ${isLine ? "F" : "P"} `);
    pieces.push(header, chunk.subarray(from, to), newline);
    from = isLine ? to + 1 : to;
  }
  return Buffer.concat(pieces);
};

/** Nothing for a record that a crash or a full disk cut short. */
const chunkOf = (line: Uint8Array): ReadonlyArray<RawChunk> => {
  const header = HEADER.exec(decoder.decode(line.subarray(0, HEADER_BYTES)))?.groups;
  if (header === undefined) return [];
  // Its newline is part of what the process wrote only when the record ends a line.
  const end = header["tag"] === "F" ? line.length : line.length - 1;
  const stream = header["stream"] === "out" ? "stdout" : "stderr";
  return [{ stream, chunk: line.slice(HEADER_BYTES, end) }];
};

/** The complete records in `bytes`, and how many bytes they take. */
const parse = (bytes: Uint8Array) => {
  const chunks: Array<RawChunk> = [];
  let taken = 0;
  for (let end = bytes.indexOf(NEWLINE); end !== -1; end = bytes.indexOf(NEWLINE, taken)) {
    chunks.push(...chunkOf(bytes.subarray(taken, end + 1)));
    taken = end + 1;
  }
  return { chunks, taken };
};

/** Where the last `count` lines of `bytes` start, and how many of them it holds. */
const lastLines = (bytes: Uint8Array, count: number) => {
  let start = bytes.length;
  let found = 0;
  let end = bytes.lastIndexOf(NEWLINE);
  while (end !== -1) {
    const before = end === 0 ? -1 : bytes.lastIndexOf(NEWLINE, end - 1);
    const isFull = bytes[before + 1 + TAG_AT] === FULL;
    if (isFull && found === count) return { start, found };
    if (isFull) found += 1;
    start = before + 1;
    end = before;
  }
  return { start: 0, found };
};

interface Log {
  seq: number;
  size: number;
  isWritten: boolean;
  isLosing: boolean;
  readonly changes: PubSub.PubSub<void>;
}

/** The output of each container that alloco reads, in a few files that replace each other. */
export const make = (dependencies: {
  readonly fs: FileSystem.FileSystem;
  readonly dir: string;
  readonly segmentBytes?: number;
}) => {
  const { fs, dir, segmentBytes = SEGMENT_BYTES } = dependencies;
  const logs = new Map<string, Log>();
  const failed = failedAs("logs");

  const pathOf = (id: string, seq: number) => `${dir}/${id}/${String(seq).padStart(8, "0")}.log`;

  const segmentsOf = (id: string) =>
    Effect.map(JsonFile.names(fs, `${dir}/${id}`), (names) =>
      Arr.sort(
        Arr.map(
          Arr.filter(names, (name) => /^\d+\.log$/u.test(name)),
          (name) => Number.parseInt(name, 10),
        ),
        Order.Number,
      ),
    );

  /** Continues the container's log, one writer at a time. */
  const begin = Effect.fnUntraced(function* (id: string) {
    const known = logs.get(id);
    if (known !== undefined) {
      known.isWritten = true;
      return;
    }
    const segments = yield* segmentsOf(id);
    const seq = segments.at(-1) ?? 1;
    const size = yield* fs.stat(pathOf(id, seq)).pipe(
      Effect.map((info) => Number(info.size)),
      JsonFile.orWhenMissing(0),
    );
    const changes = yield* PubSub.sliding<void>(1);
    logs.set(id, { seq, size, isWritten: true, isLosing: false, changes });
  }, Effect.mapError(failed));

  /** Drops the output when the disk refuses it: a container must never wait for its log. */
  const append = Effect.fnUntraced(function* (id: string, output: OutputChunk) {
    const log = logs.get(id);
    if (log === undefined) return;
    const now = yield* DateTime.now;
    const records = recordsOf(DateTime.formatIso(now), output);
    yield* Effect.gen(function* () {
      if (log.size > 0 && log.size + records.length > segmentBytes) {
        log.seq += 1;
        log.size = 0;
        yield* fs.remove(pathOf(id, log.seq - SEGMENTS), { force: true });
      }
      if (log.size === 0) {
        yield* fs.makeDirectory(`${dir}/${id}`, { recursive: true, mode: JsonFile.PRIVATE_DIR });
      }
      // A write that failed part way left an unfinished record: the newline ends it.
      const bytes = log.isLosing ? Buffer.concat([Uint8Array.of(NEWLINE), records]) : records;
      yield* fs.writeFile(pathOf(id, log.seq), bytes, { flag: "a", mode: JsonFile.PRIVATE_FILE });
      log.size += bytes.length;
      log.isLosing = false;
    }).pipe(
      Effect.catch((error) => {
        if (log.isLosing) return Effect.void;
        log.isLosing = true;
        return Effect.logWarning("a container's output is not being saved", { id, error });
      }),
    );
    yield* PubSub.publish(log.changes, undefined);
  });

  const finish = Effect.fnUntraced(function* (id: string) {
    const log = logs.get(id);
    if (log === undefined) return;
    log.isWritten = false;
    yield* PubSub.publish(log.changes, undefined);
  });

  const startOf = Effect.fnUntraced(function* (
    id: string,
    segments: ReadonlyArray<number>,
    tail: number | undefined,
  ) {
    const first = { seq: segments[0] ?? 1, offset: 0 };
    if (tail === undefined) return first;
    let missing = tail;
    for (const seq of Arr.reverse(segments)) {
      const bytes = yield* fs
        .readFile(pathOf(id, seq))
        .pipe(JsonFile.orWhenMissing(new Uint8Array()));
      const { start, found } = lastLines(bytes, missing);
      missing -= found;
      if (start > 0) return { seq, offset: start };
    }
    return first;
  });

  const read = (id: string, { tail, follow = false }: LogOptions = {}) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const log = follow ? logs.get(id) : undefined;
        const changes = log === undefined ? undefined : yield* PubSub.subscribe(log.changes);
        const segments = yield* segmentsOf(id);
        const position = yield* startOf(id, segments, tail);

        /** `null` at the end. */
        const next: Effect.Effect<ReadonlyArray<RawChunk> | null, PlatformError.PlatformError> =
          Effect.gen(function* () {
            // Read before the file: what is written after the last read comes with a change.
            const isWritten = log?.isWritten === true;
            const newest = log?.seq ?? segments.at(-1) ?? 0;
            const { seq, offset } = position;
            const bytes = yield* fs
              .stream(pathOf(id, seq), { offset, bytesToRead: READ_BYTES })
              .pipe(
                Stream.runCollect,
                Effect.map((chunks) => Buffer.concat(Array.from(chunks))),
                JsonFile.orWhenMissing(new Uint8Array()),
              );
            const { chunks, taken } = parse(bytes);
            position.offset += taken;
            if (taken > 0) return chunks;
            if (seq < newest) {
              position.seq += 1;
              position.offset = 0;
              return [];
            }
            if (!isWritten || changes === undefined) return null;
            yield* PubSub.take(changes);
            return [];
          });
        return Stream.fromEffectRepeat(next).pipe(
          Stream.takeWhile((chunks) => chunks !== null),
          Stream.flatMap((chunks) => Stream.fromIterable(chunks ?? [])),
        );
      }),
    ).pipe(Stream.mapError(failed));

  const remove = Effect.fnUntraced(function* (id: string) {
    yield* finish(id);
    logs.delete(id);
    yield* Effect.mapError(fs.remove(`${dir}/${id}`, { recursive: true, force: true }), failed);
  });

  return { begin, append, finish, read, remove };
};

/** Where containerd writes the output of a container that restarts without alloco. */
export const outputOf = (engineDir: string, id: string) => `${engineDir}/logs/${id}/output.log`;

/** The lines of `text` with their line breaks, or its last `tail` ones. */
export const linesOf = (text: string, tail?: number) => {
  const lines = text.split(/(?<=\n)/u);
  return tail === undefined ? lines : Arr.takeRight(lines, tail);
};

export const olderOf = (path: string) => `${path}.1`;

/**
 * Moves a log that containerd writes and that grew too long to `<path>.1`, and empties it in place.
 * The shim keeps the file open for appending, so its next write lands at the start.
 */
export const bound = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, path: string) {
  const size = yield* fs.stat(path).pipe(
    Effect.map((info) => Number(info.size)),
    JsonFile.orWhenMissing(0),
  );
  if (size <= SEGMENT_BYTES) return;
  yield* fs.copyFile(path, olderOf(path));
  yield* fs.truncate(path);
});
