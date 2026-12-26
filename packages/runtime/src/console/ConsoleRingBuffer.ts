/**
 * Per-unit append-only JSONL segment ring on disk (`<dir>/<unitId>/`). Prunes whole segments
 * without rewriting files; `seq` is strictly monotonic across restarts and pruning.
 */
import { FileMode } from "@alloco/contract";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import type { MaskedText } from "#engine/Masking.ts";

import { ConsoleRingError } from "./ConsoleErrors.ts";

const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });

const LINE_STREAMS = ["stdout", "stderr", "stdin"] as const;
export type LineStream = (typeof LINE_STREAMS)[number];

const Line = Schema.Struct({
  seq: Schema.Int,
  at: Schema.Int,
  stream: Schema.Literals(LINE_STREAMS),
  text: Schema.String,
});
export type ConsoleLine = typeof Line.Type;

const LineJson = Schema.fromJsonString(Line);
const encodeLine = Schema.encodeEffect(LineJson);
const decodeLine = Schema.decodeUnknownResult(LineJson);

export interface LineDraft {
  readonly stream: LineStream;
  readonly text: MaskedText;
}

export interface Appended {
  readonly lines: ReadonlyArray<ConsoleLine>;
  readonly failure: ConsoleRingError | undefined;
}

export interface Page {
  readonly lines: ReadonlyArray<ConsoleLine>;
  /** Newest assigned `seq` (`0` if empty). */
  readonly lastSeq: number;
  /** True if lines after the requested cursor were pruned before this read. */
  readonly truncated: boolean;
}

export interface RangeTail {
  readonly lines: ReadonlyArray<ConsoleLine>;
  /** True if earlier lines in the range were omitted due to `limit`, pruning, or failed persistence. */
  readonly truncated: boolean;
  /** True if at least one line in the range remains on disk, or the range is empty. */
  readonly available: boolean;
}

export interface RingOptions {
  readonly dir: string;
  readonly maxBytes?: number;
  readonly segmentBytes?: number;
}

export const DAY_MS = 24 * 60 * 60 * 1000;
const MiB = 1024 * 1024;
export const RETENTION_MS = 7 * DAY_MS;
export const DEFAULT_MAX_BYTES = 100 * MiB;
export const DEFAULT_SEGMENT_BYTES = 4 * MiB;
const DEFAULT_PAGE_LIMIT = 500;
export const MAX_PAGE_LIMIT = 5000;

interface Segment {
  readonly name: string;
  readonly firstSeq: number;
  readonly firstAt: number;
  /** Timestamp of newest line; for segments loaded from disk, upper-bounded by the next segment's `firstAt`. */
  lastAt: number;
  bytes: number;
  /** True after a failed or torn write; prevents further appends to this segment. */
  sealed: boolean;
}

interface UnitRing {
  readonly dir: string;
  readonly segments: Array<Segment>;
  nextSeq: number;
  lastAt: number;
  readonly lock: Lease.Mutex<typeof LockOrder.Locks.ringUnit>;
  /** Set when the ring directory failed to open; lines continue numbering in memory only. */
  readonly broken: ConsoleRingError | undefined;
}

export interface Ring {
  /**
   * Assigns monotonic `seq` numbers and timestamps, then persists best-effort; disk failures
   * return in `failure` without blocking numbering. Oversized lines are truncated with `TRUNCATED_MARKER`.
   */
  readonly append: (unitId: string, drafts: ReadonlyArray<LineDraft>) => Effect.Effect<Appended>;
  /** Returns up to `limit` lines with `seq > afterSeq`, oldest first. */
  readonly readAfter: (
    unitId: string,
    afterSeq: number,
    limit?: number,
  ) => Effect.Effect<Page, ConsoleRingError>;
  /** Returns up to `limit` newest lines in `[firstSeq, lastSeq]` (oldest first), reading only overlapping segments newest first. */
  readonly readRange: (
    unitId: string,
    range: { readonly firstSeq: number; readonly lastSeq: number | null },
    limit?: number,
  ) => Effect.Effect<RangeTail, ConsoleRingError>;
  /** Most recent retained line at or after `firstSeq` that matches, newest segments first. */
  readonly lastMatching: (
    unitId: string,
    firstSeq: number,
    matches: (line: ConsoleLine) => boolean,
  ) => Effect.Effect<ConsoleLine | undefined, ConsoleRingError>;
  readonly lastSeq: (unitId: string) => Effect.Effect<number>;
  /** Drops expired or over-quota segments. */
  readonly prune: (unitId: string) => Effect.Effect<void, ConsoleRingError>;
  /**
   * Prunes the rings of the units `live` answers and deletes every other one. It asks `live` only
   * after listing them, so a unit made meanwhile keeps its ring.
   */
  readonly sweep: <E, R>(
    live: Effect.Effect<ReadonlySet<string>, E, R>,
  ) => Effect.Effect<Swept, ConsoleRingError | E, R>;
}

export interface Swept {
  readonly pruned: number;
  readonly removed: number;
}

export const TRUNCATED_MARKER = " …[truncated]";

const SEGMENT_NAME = /^\d{16}-\d{16}\.jsonl$/u;
const UNIT_DIR = /^[a-z][a-z0-9_]{0,63}$/u;

const pad = (value: number) => Str.padStart(16, "0")(String(value));
const segmentName = (firstSeq: number, firstAt: number) => `${pad(firstSeq)}-${pad(firstAt)}.jsonl`;

const segmentOf = (name: string, bytes: number): Segment => {
  const [seq, at = "0"] = Str.split(name.slice(0, name.indexOf(".")), "-");
  return {
    name,
    firstSeq: Number(seq),
    firstAt: Number(at),
    lastAt: Number(at),
    bytes,
    sealed: false,
  };
};

interface Batch {
  readonly text: string;
  readonly bytes: number;
  readonly at: number;
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

const bySeq = Order.mapInput(Order.Number, (segment: Segment) => segment.firstSeq);

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

const parseLines = (bytes: Uint8Array): ReadonlyArray<ConsoleLine> =>
  Arr.filterMap(Str.split(decoder.decode(bytes), "\n"), (raw) =>
    raw.length === 0 ? Result.failVoid : Result.mapError(decodeLine(raw), () => undefined),
  );

export const make = Effect.fn("ConsoleRing.make")(function* (options: RingOptions) {
  const fs = yield* FileSystem.FileSystem;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const segmentBytes = Math.min(options.segmentBytes ?? DEFAULT_SEGMENT_BYTES, maxBytes);
  const units = new Map<string, UnitRing>();
  const opening = yield* Lease.mutex(LockOrder.Locks.ringOpening);

  const failure =
    (unitId: string, operation: string) =>
    (error: { readonly message: string }): ConsoleRingError =>
      ConsoleRingError.make({ unitId, operation, detail: error.message });

  const pathOf = (unit: UnitRing, segment: Segment) => `${unit.dir}/${segment.name}`;

  const recover = Effect.fnUntraced(function* (unitId: string, dir: string, last: Segment) {
    const bytes = yield* fs
      .readFile(`${dir}/${last.name}`)
      .pipe(Effect.mapError(failure(unitId, "recover")));
    last.sealed = bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a;
    const newest = Arr.last(parseLines(bytes));
    return Option.match(newest, {
      onNone: () => ({ nextSeq: last.firstSeq, lastAt: last.firstAt }),
      onSome: (line) => ({ nextSeq: line.seq + 1, lastAt: line.at }),
    });
  });

  const listSegments = Effect.fnUntraced(function* (unitId: string, dir: string) {
    const names = yield* fs.readDirectory(dir).pipe(Effect.mapError(failure(unitId, "open")));
    const segments = yield* Effect.forEach(
      Arr.filter(names, (name) => SEGMENT_NAME.test(name)),
      (name) =>
        fs.stat(`${dir}/${name}`).pipe(
          Effect.mapBoth({
            onFailure: failure(unitId, "open"),
            onSuccess: (info) => segmentOf(name, Number(info.size)),
          }),
        ),
      { concurrency: 1 },
    );
    const sorted = Arr.sort(segments, bySeq);
    for (const [index, segment] of sorted.entries()) {
      segment.lastAt = sorted[index + 1]?.firstAt ?? segment.firstAt;
    }
    return sorted;
  });

  const open = Effect.fnUntraced(function* (unitId: string) {
    if (!UNIT_DIR.test(unitId)) {
      return yield* ConsoleRingError.make({ unitId, operation: "open", detail: "invalid unit id" });
    }
    const dir = `${options.dir}/${unitId}`;
    yield* fs
      .makeDirectory(dir, { recursive: true, mode: PRIVATE_DIRECTORY })
      .pipe(Effect.mapError(failure(unitId, "open")));
    const segments = yield* listSegments(unitId, dir);
    const last = segments.at(-1);
    const resumed =
      last === undefined ? { nextSeq: 1, lastAt: 0 } : yield* recover(unitId, dir, last);
    if (last !== undefined) last.lastAt = resumed.lastAt;
    const lock = yield* Lease.mutex(LockOrder.Locks.ringUnit, unitId);
    const unit: UnitRing = { dir, segments, ...resumed, lock, broken: undefined };
    return unit;
  });

  const unopened = (unitId: string, broken: ConsoleRingError) =>
    Effect.map(Lease.mutex(LockOrder.Locks.ringUnit, unitId), (lock): UnitRing => ({
      dir: `${options.dir}/${unitId}`,
      segments: [],
      nextSeq: 1,
      lastAt: 0,
      lock,
      broken,
    }));

  const unitOf = (unitId: string) =>
    opening.use(() =>
      Effect.suspend(() => {
        const known = units.get(unitId);
        if (known !== undefined) return Effect.succeed(known);
        return open(unitId).pipe(
          Effect.catchTags({ ConsoleRingError: (error) => unopened(unitId, error) }),
          Effect.tap((unit) =>
            Effect.sync(() => {
              units.set(unitId, unit);
            }),
          ),
        );
      }),
    );

  const usable = (unit: UnitRing) =>
    unit.broken === undefined ? Effect.succeed(unit) : Effect.fail(unit.broken);

  const roll = Effect.fnUntraced(function* (
    unitId: string,
    unit: UnitRing,
    at: number,
    firstSeq: number,
  ) {
    const segment: Segment = {
      name: segmentName(firstSeq, at),
      firstSeq,
      firstAt: at,
      lastAt: at,
      bytes: 0,
      sealed: false,
    };
    yield* fs
      .writeFile(pathOf(unit, segment), new Uint8Array(0), { flag: "a" })
      .pipe(Effect.mapError(failure(unitId, "rotate")));
    unit.segments.push(segment);
    return segment;
  });

  const removeOldest = Effect.fnUntraced(function* (unitId: string, unit: UnitRing) {
    const oldest = unit.segments.shift();
    if (oldest === undefined) return;
    yield* fs
      .remove(pathOf(unit, oldest), { force: true })
      .pipe(Effect.mapError(failure(unitId, "prune")));
  });

  const totalBytes = (unit: UnitRing) =>
    Arr.reduce(unit.segments, 0, (sum, segment) => sum + segment.bytes);

  const newestExpired = (unit: UnitRing, cutoff: number) => {
    const newest = unit.segments.at(-1);
    return newest !== undefined && newest.bytes > 0 && newest.lastAt < cutoff;
  };

  const oldestDroppable = (unit: UnitRing, cutoff: number) => {
    const [oldest, next] = unit.segments;
    if (oldest === undefined || next === undefined) return false;
    return oldest.lastAt < cutoff || totalBytes(unit) > maxBytes;
  };

  const pruneLocked = Effect.fnUntraced(function* (unitId: string, unit: UnitRing, now: number) {
    const cutoff = now - RETENTION_MS;
    if (newestExpired(unit, cutoff)) yield* roll(unitId, unit, now, unit.nextSeq);
    while (oldestDroppable(unit, cutoff)) yield* removeOldest(unitId, unit);
  });

  const encodeRecord = (unitId: string, line: ConsoleLine) =>
    encodeLine(line).pipe(
      Effect.mapBoth({
        onFailure: (error) =>
          ConsoleRingError.make({ unitId, operation: "append", detail: error.message }),
        onSuccess: (json) => {
          const record = `${json}\n`;
          return { record, size: encoder.encode(record).length };
        },
      }),
    );

  const cutTo = (line: ConsoleLine, kept: number): ConsoleLine => {
    const cut = isHighSurrogate(line.text.charCodeAt(kept - 1)) ? kept - 1 : kept;
    return { ...line, text: `${line.text.slice(0, cut)}${TRUNCATED_MARKER}` };
  };

  const recordOf = Effect.fnUntraced(function* (unitId: string, line: ConsoleLine) {
    const whole = yield* encodeRecord(unitId, line);
    if (whole.size <= segmentBytes) return whole;
    let best = yield* encodeRecord(unitId, cutTo(line, 0));
    if (best.size > segmentBytes) {
      return yield* ConsoleRingError.make({
        unitId,
        operation: "append",
        detail: `a record does not fit in ${segmentBytes} bytes`,
      });
    }
    let low = 1;
    let high = line.text.length - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = yield* encodeRecord(unitId, cutTo(line, middle));
      if (candidate.size <= segmentBytes) {
        best = candidate;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return best;
  });

  const writeOut = (unitId: string, unit: UnitRing, segment: Segment, batch: Batch) =>
    fs.writeFile(pathOf(unit, segment), encoder.encode(batch.text), { flag: "a" }).pipe(
      Effect.mapError(failure(unitId, "append")),
      Effect.tapError(() =>
        Effect.sync(() => {
          segment.sealed = true;
        }),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          segment.bytes += batch.bytes;
          segment.lastAt = batch.at;
        }),
      ),
    );

  const fits = (segment: Segment | undefined, batch: Batch, size: number): segment is Segment =>
    segment !== undefined && !segment.sealed && segment.bytes + batch.bytes + size <= segmentBytes;

  const persist = Effect.fnUntraced(function* (
    unitId: string,
    unit: UnitRing,
    lines: ReadonlyArray<ConsoleLine>,
  ) {
    let segment = unit.segments.at(-1);
    let batch: Batch = { text: "", bytes: 0, at: 0 };
    for (const line of lines) {
      const { record, size } = yield* recordOf(unitId, line);
      if (!fits(segment, batch, size)) {
        if (segment !== undefined && batch.bytes > 0) yield* writeOut(unitId, unit, segment, batch);
        batch = { text: "", bytes: 0, at: 0 };
        segment = yield* roll(unitId, unit, line.at, line.seq);
      }
      batch = { text: batch.text + record, bytes: batch.bytes + size, at: line.at };
    }
    if (segment !== undefined && batch.bytes > 0) yield* writeOut(unitId, unit, segment, batch);
  });

  const append: Ring["append"] = (unitId, drafts) =>
    Effect.flatMap(unitOf(unitId), (unit) =>
      unit.lock.use(() =>
        Effect.gen(function* () {
          if (drafts.length === 0) return { lines: [], failure: undefined };
          const at = yield* Clock.currentTimeMillis;
          const lines = Arr.map(drafts, (draft, index): ConsoleLine => ({
            seq: unit.nextSeq + index,
            at,
            stream: draft.stream,
            text: draft.text,
          }));
          unit.nextSeq += lines.length;
          unit.lastAt = at;
          if (unit.broken !== undefined) return { lines, failure: unit.broken };
          const failed = yield* persist(unitId, unit, lines).pipe(
            Effect.andThen(pruneLocked(unitId, unit, at)),
            Effect.match({ onFailure: (error) => error, onSuccess: () => undefined }),
          );
          return { lines, failure: failed };
        }),
      ),
    );

  const segmentsAfter = (unit: UnitRing, afterSeq: number) => {
    const start = Arr.findLastIndex(unit.segments, (segment) => segment.firstSeq <= afterSeq + 1);
    return unit.segments.slice(Option.getOrElse(start, () => 0));
  };

  const collect = Effect.fnUntraced(function* (
    unitId: string,
    unit: UnitRing,
    afterSeq: number,
    limit: number,
    cutoff: number,
  ) {
    const lines: Array<ConsoleLine> = [];
    for (const segment of segmentsAfter(unit, afterSeq)) {
      if (lines.length >= limit) break;
      if (segment.bytes === 0) continue;
      const bytes = yield* fs
        .readFile(pathOf(unit, segment))
        .pipe(Effect.mapError(failure(unitId, "read")));
      for (const line of parseLines(bytes)) {
        if (line.seq > afterSeq && line.at >= cutoff && lines.length < limit) lines.push(line);
      }
    }
    return lines;
  });

  const readLocked = <A>(
    unitId: string,
    limit: number,
    read: (
      unit: UnitRing,
      cutoff: number,
      bounded: number,
    ) => Effect.Effect<A, ConsoleRingError, never>,
  ) =>
    Effect.flatMap(Effect.flatMap(unitOf(unitId), usable), (unit) =>
      unit.lock.use(() =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          yield* pruneLocked(unitId, unit, now);
          const bounded = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(limit)));
          return yield* read(unit, now - RETENTION_MS, bounded);
        }),
      ),
    );

  const readAfter: Ring["readAfter"] = (unitId, afterSeq, limit = DEFAULT_PAGE_LIMIT) =>
    readLocked(unitId, limit, (unit, cutoff, bounded) =>
      Effect.map(collect(unitId, unit, afterSeq, bounded, cutoff), (lines) => {
        const lastSeq = unit.nextSeq - 1;
        const next = lines[0]?.seq ?? lastSeq + 1;
        return { lines, lastSeq, truncated: afterSeq + 1 < next && afterSeq < lastSeq };
      }),
    );

  const segmentLines = Effect.fnUntraced(function* (
    unitId: string,
    unit: UnitRing,
    index: number,
    range: { readonly first: number; readonly last: number; readonly cutoff: number },
  ) {
    const segment = unit.segments[index];
    if (segment === undefined || segment.bytes === 0 || segment.firstSeq > range.last) return [];
    const bytes = yield* fs
      .readFile(pathOf(unit, segment))
      .pipe(Effect.mapError(failure(unitId, "read")));
    return Arr.filter(
      parseLines(bytes),
      (line) => line.seq >= range.first && line.seq <= range.last && line.at >= range.cutoff,
    );
  });

  const collectTail = Effect.fnUntraced(function* (
    unitId: string,
    unit: UnitRing,
    range: { readonly first: number; readonly last: number; readonly cutoff: number },
    limit: number,
    matches?: (line: ConsoleLine) => boolean,
  ) {
    const chunks: Array<ReadonlyArray<ConsoleLine>> = [];
    let count = 0;
    for (let index = unit.segments.length - 1; index >= 0 && count < limit; index -= 1) {
      const lines = yield* segmentLines(unitId, unit, index, range);
      const kept = matches === undefined ? lines : Arr.filter(lines, matches);
      chunks.unshift(kept);
      count += kept.length;
      if ((unit.segments[index]?.firstSeq ?? 0) <= range.first) break;
    }
    return Arr.takeRight(Arr.flatten(chunks), limit);
  });

  const readRange: Ring["readRange"] = (unitId, range, limit = DEFAULT_PAGE_LIMIT) =>
    readLocked(unitId, limit, (unit, cutoff, bounded) => {
      const last = Math.min(range.lastSeq ?? Number.MAX_SAFE_INTEGER, unit.nextSeq - 1);
      const span = { first: range.firstSeq, last, cutoff };
      return Effect.map(collectTail(unitId, unit, span, bounded), (lines) => {
        const oldest = lines[0]?.seq;
        return {
          lines,
          truncated: oldest !== undefined && oldest > range.firstSeq,
          available: oldest !== undefined || range.firstSeq > last,
        };
      });
    });

  const lastMatching: Ring["lastMatching"] = (unitId, first, matches) =>
    readLocked(unitId, 1, (unit, cutoff) =>
      Effect.map(
        collectTail(unitId, unit, { first, last: unit.nextSeq - 1, cutoff }, 1, matches),
        ([line]) => line,
      ),
    );

  const lastSeq: Ring["lastSeq"] = (unitId) =>
    Effect.map(unitOf(unitId), (unit) => unit.nextSeq - 1);

  const prune: Ring["prune"] = (unitId) =>
    Effect.flatMap(Effect.flatMap(unitOf(unitId), usable), (unit) =>
      unit.lock.use(() =>
        Effect.flatMap(Clock.currentTimeMillis, (now) => pruneLocked(unitId, unit, now)),
      ),
    );

  const removeRing = (unitId: string) =>
    opening.use(() =>
      Effect.gen(function* () {
        const remove = fs
          .remove(`${options.dir}/${unitId}`, { recursive: true, force: true })
          .pipe(Effect.mapError(failure(unitId, "prune")));
        const known = units.get(unitId);
        if (known === undefined) return yield* remove;
        yield* known.lock.use(() => remove);
        units.delete(unitId);
      }),
    );

  const sweep: Ring["sweep"] = Effect.fnUntraced(function* (live) {
    const exists = yield* fs.exists(options.dir).pipe(Effect.mapError(failure("console", "prune")));
    if (!exists) return { pruned: 0, removed: 0 };
    const names = yield* fs
      .readDirectory(options.dir)
      .pipe(Effect.mapError(failure("console", "prune")));
    const keep = yield* live;
    let pruned = 0;
    let removed = 0;
    for (const unitId of Arr.filter(names, (name) => UNIT_DIR.test(name))) {
      if (keep.has(unitId)) {
        yield* prune(unitId);
        pruned += 1;
      } else {
        yield* removeRing(unitId);
        removed += 1;
      }
    }
    return { pruned, removed };
  });

  const ring: Ring = { append, readAfter, readRange, lastMatching, lastSeq, prune, sweep };
  return ring;
});
