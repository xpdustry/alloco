import { FileMode } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import * as Order from "effect/Order";
import type * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { EngineError } from "../EngineErrors.ts";
import type { LogOptions, OutputChunk, RawChunk } from "../EngineTypes.ts";
import * as JsonFile from "./JsonFile.ts";

const PRIVATE_DIR = FileMode.dirOf({ owner: { r: true, w: true, x: true } });
const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });
const SEGMENT_BYTES = 10 * 1024 * 1024;
const SEGMENTS = 3;
const READ_BYTES = 1024 * 1024;
const PIECE_BYTES = 32 * 1024;
const OPERATION = "logs";
const NEWLINE = 10;
const FULL = 70;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const HEADER = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z std(?<stream>out|err) (?<tag>[FP]) /u;
const HEADER_BYTES = "2026-01-01T00:00:00.000Z stdout F ".length;
const TAG_AT = HEADER_BYTES - 2;

/** `chunk` as the records of the CRI log format: `F` ends a line, `P` is a part of one. */
export const recordsOf = (at: string, { stream, chunk }: OutputChunk): Uint8Array => {
  const full = encoder.encode(`${at} ${stream} F `);
  const partial = encoder.encode(`${at} ${stream} P `);
  const newline = Uint8Array.of(NEWLINE);
  const pieces: Array<Uint8Array> = [];
  let from = 0;
  while (from < chunk.length) {
    const end = chunk.indexOf(NEWLINE, from);
    const isLine = end !== -1 && end - from <= PIECE_BYTES;
    const to = isLine ? end : Math.min(chunk.length, from + PIECE_BYTES);
    pieces.push(isLine ? full : partial, chunk.subarray(from, to), newline);
    from = isLine ? to + 1 : to;
  }
  return Buffer.concat(pieces);
};

/** `null` for a record that a crash or a full disk cut short. */
const chunkOf = (line: Uint8Array): RawChunk | null => {
  const header = HEADER.exec(decoder.decode(line.subarray(0, HEADER_BYTES)))?.groups;
  if (header === undefined) return null;
  const stream = header["stream"] === "out" ? "stdout" : "stderr";
  const isFull = header["tag"] === "F";
  // Its newline is part of what the process wrote only when the record ends a line.
  return { stream, chunk: line.slice(HEADER_BYTES, isFull ? line.length : line.length - 1) };
};

/** The complete records in `bytes`, and how many bytes they take. */
const parse = (bytes: Uint8Array) => {
  const chunks: Array<RawChunk> = [];
  let from = 0;
  for (let end = bytes.indexOf(NEWLINE); end !== -1; end = bytes.indexOf(NEWLINE, from)) {
    const chunk = chunkOf(bytes.subarray(from, end + 1));
    if (chunk !== null) chunks.push(chunk);
    from = end + 1;
  }
  return { chunks, taken: from };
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

interface Segment {
  readonly scope: Scope.Closeable;
  readonly file: FileSystem.File;
}

interface Log {
  seq: number;
  size: number;
  segment: Segment | null;
  isWritten: boolean;
  isLosing: boolean;
  readonly changes: PubSub.PubSub<void>;
}

interface Position {
  readonly seq: number;
  readonly offset: number;
}

export const make = (dependencies: {
  readonly fs: FileSystem.FileSystem;
  readonly dir: string;
  readonly segmentBytes?: number;
}) => {
  const { fs, dir, segmentBytes = SEGMENT_BYTES } = dependencies;
  const logs = new Map<string, Log>();

  const pathOf = (id: string, seq: number) => `${dir}/${id}/${String(seq).padStart(8, "0")}.log`;

  const failed = (error: { readonly message: string }) =>
    EngineError.make({ operation: OPERATION, detail: error.message });

  const segmentsOf = (id: string) =>
    Effect.map(JsonFile.names(fs, `${dir}/${id}`), (names) =>
      Arr.sort(
        Arr.flatMap(names, (name) => {
          const seq = /^(?<seq>\d+)\.log$/u.exec(name)?.groups?.["seq"];
          return seq === undefined ? [] : [Number(seq)];
        }),
        Order.Number,
      ),
    );

  const close = (log: Log) =>
    Effect.suspend(() => {
      const { segment } = log;
      log.segment = null;
      return segment === null ? Effect.void : Scope.close(segment.scope, Exit.void);
    });

  const opened = Effect.fnUntraced(function* (id: string, log: Log) {
    if (log.segment !== null) return log.segment;
    yield* fs.makeDirectory(`${dir}/${id}`, { recursive: true, mode: PRIVATE_DIR });
    const scope = yield* Scope.make();
    const segment = yield* Effect.gen(function* () {
      const file = yield* fs.open(pathOf(id, log.seq), { flag: "a", mode: PRIVATE_FILE });
      const { size } = yield* file.stat;
      return { file, size: Number(size) };
    }).pipe(
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    );
    log.size = segment.size;
    log.segment = { scope, file: segment.file };
    return log.segment;
  });

  const rotate = Effect.fnUntraced(function* (id: string, log: Log) {
    yield* close(log);
    log.seq += 1;
    log.size = 0;
    const kept = yield* segmentsOf(id);
    yield* Effect.forEach(
      Arr.filter(kept, (seq) => seq <= log.seq - SEGMENTS),
      (seq) => fs.remove(pathOf(id, seq), { force: true }),
      { concurrency: 1, discard: true },
    );
  });

  /** Continues the container's log, one writer at a time. */
  const begin = Effect.fnUntraced(function* (id: string) {
    const known = logs.get(id);
    if (known !== undefined) {
      known.isWritten = true;
      return;
    }
    const segments = yield* Effect.mapError(segmentsOf(id), failed);
    logs.set(id, {
      seq: segments.at(-1) ?? 1,
      size: 0,
      segment: null,
      isWritten: true,
      isLosing: false,
      changes: yield* PubSub.sliding<void>(1),
    });
  });

  /** Drops the output when the disk refuses it: a container must never wait for its log. */
  const append = Effect.fnUntraced(function* (id: string, output: OutputChunk) {
    const log = logs.get(id);
    if (log === undefined) return;
    const now = yield* DateTime.now;
    const records = recordsOf(DateTime.formatIso(now), output);
    yield* Effect.gen(function* () {
      yield* opened(id, log);
      if (log.size > 0 && log.size + records.length > segmentBytes) yield* rotate(id, log);
      const { file } = yield* opened(id, log);
      // A write that failed part way left an unfinished record: the newline ends it.
      yield* file.writeAll(
        log.isLosing ? Buffer.concat([Uint8Array.of(NEWLINE), records]) : records,
      );
      log.size += records.length;
      log.isLosing = false;
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* close(log);
          if (log.isLosing) return;
          log.isLosing = true;
          yield* Effect.logWarning("a container's output is not being saved", { id, error });
        }),
      ),
    );
    yield* PubSub.publish(log.changes, undefined);
  });

  const finish = Effect.fnUntraced(function* (id: string) {
    const log = logs.get(id);
    if (log === undefined) return;
    log.isWritten = false;
    yield* close(log);
    yield* PubSub.publish(log.changes, undefined);
  });

  const bytesAt = (id: string, { seq, offset }: Position) =>
    fs.stream(pathOf(id, seq), { offset, bytesToRead: READ_BYTES }).pipe(
      Stream.runCollect,
      Effect.map((chunks) => Buffer.concat(Array.from(chunks))),
      JsonFile.orWhenMissing(new Uint8Array()),
    );

  const startOf = Effect.fnUntraced(function* (
    id: string,
    segments: ReadonlyArray<number>,
    tail: number | undefined,
  ) {
    const first: Position = { seq: segments[0] ?? 1, offset: 0 };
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

  const newestOf = Effect.fnUntraced(function* (id: string, segments: ReadonlyArray<number>) {
    const seq = segments.at(-1) ?? 0;
    const size = yield* fs.stat(pathOf(id, seq)).pipe(
      Effect.map((info) => Number(info.size)),
      JsonFile.orWhenMissing(0),
    );
    return { seq, offset: size } satisfies Position;
  });

  const read = (id: string, { tail, follow = false }: LogOptions = {}) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const log = logs.get(id);
        const changes = log === undefined ? undefined : yield* PubSub.subscribe(log.changes);
        const segments = yield* segmentsOf(id);
        const until = yield* newestOf(id, segments);
        let position = yield* startOf(id, segments, tail);

        const isPast = (end: Position) =>
          position.seq > end.seq || (position.seq === end.seq && position.offset >= end.offset);

        const next: Effect.Effect<ReadonlyArray<RawChunk> | null, PlatformError.PlatformError> =
          Effect.gen(function* () {
            if (!follow && isPast(until)) return null;
            const isWritten = follow && log !== undefined && log.isWritten;
            const newest = log?.seq ?? until.seq;
            const bytes = yield* bytesAt(id, position);
            const { chunks, taken } = parse(bytes);
            const isStuck = taken === 0 && bytes.length === READ_BYTES;
            if (taken > 0 || isStuck) {
              position = { ...position, offset: position.offset + (isStuck ? READ_BYTES : taken) };
              return chunks;
            }
            if (position.seq < newest) {
              position = { seq: position.seq + 1, offset: 0 };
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
