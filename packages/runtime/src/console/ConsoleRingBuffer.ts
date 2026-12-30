/**
 * The last lines of each unit's console, as JSON lines in the segment files of `<dir>/<unitId>/`.
 * Whole segments are dropped, never rewritten. A `seq` is never used twice, over restarts too.
 */
import { FileMode } from "@alloco/contract";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import type { MaskedText } from "#engine/Masking.ts";

import { ConsoleRingError } from "./ConsoleErrors.ts";

const Line = Schema.Struct({
  seq: Schema.Int,
  at: Schema.Int,
  stream: Schema.Literals(["stdout", "stderr", "stdin"]),
  text: Schema.String,
});
export type ConsoleLine = typeof Line.Type;
const LineJson = Schema.fromJsonString(Line);
const encodeLine = Schema.encodeEffect(LineJson);
const decodeLine = Schema.decodeUnknownResult(LineJson);

export interface LineDraft {
  readonly stream: ConsoleLine["stream"];
  readonly text: MaskedText;
}

export interface Page {
  readonly lines: ReadonlyArray<ConsoleLine>;
  /** The newest `seq` given out, or 0. */
  readonly lastSeq: number;
  /** Whether lines after the cursor are gone. */
  readonly truncated: boolean;
}

export interface RingOptions {
  readonly dir: string;
  readonly maxBytes?: number;
  readonly segmentBytes?: number;
}

const MiB = 1024 * 1024;
const RETENTION_MS = Duration.toMillis("7 days");
const DEFAULT_PAGE_LIMIT = 500;
const MAX_PAGE_LIMIT = 5000;
const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });
const SEGMENT_NAME = /^(?<seq>\d{16})-(?<at>\d{16})\.jsonl$/u;
const UNIT_DIR = /^[a-z][a-z0-9_]{0,63}$/u;

interface Segment {
  readonly name: string;
  readonly firstSeq: number;
  readonly firstAt: number;
  bytes: number;
}

interface UnitRing {
  readonly segments: Array<Segment>;
  nextSeq: number;
  lastAt: number;
  /** Whether the newest segment may end within a line, so that no other may follow it. */
  torn: boolean;
  /** Why the directory could not be opened. Its lines are only numbered, in memory. */
  readonly broken?: ConsoleRingError;
}

type Matches = (line: ConsoleLine) => boolean;

const isRingError = Schema.is(ConsoleRingError);
const pad = (value: number) => Str.padStart(16, "0")(String(value));
const encoder = new TextEncoder();

const parseLines = (text: string): ReadonlyArray<ConsoleLine> =>
  Arr.getSuccesses(Arr.map(Str.split(text, "\n"), (line) => decodeLine(line)));

const bounded = (limit: number) => Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(limit)));

export const make = Effect.fn("ConsoleRing.make")(function* (options: RingOptions) {
  const { dir, maxBytes = 100 * MiB, segmentBytes = 4 * MiB } = options;
  const fs = yield* FileSystem.FileSystem;
  const units = new Map<string, UnitRing>();
  const locks = Lease.keyed(LockOrder.Locks.ringUnit);

  const failing =
    (unitId: string, operation: string) =>
    <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>) =>
      Effect.mapError(effect, (error) =>
        isRingError(error)
          ? error
          : ConsoleRingError.make({ unitId, operation, detail: error.message }),
      );

  const open = Effect.fnUntraced(function* (unitId: string) {
    const unitDir = `${dir}/${unitId}`;
    yield* fs.makeDirectory(unitDir, { recursive: true, mode: PRIVATE_DIRECTORY });
    const names = yield* Effect.map(fs.readDirectory(unitDir), Arr.sort(Order.String));
    const segments: Array<Segment> = [];
    for (const name of names) {
      const { seq, at } = SEGMENT_NAME.exec(name)?.groups ?? {};
      if (seq === undefined || at === undefined) continue;
      const { size } = yield* fs.stat(`${unitDir}/${name}`);
      segments.push({ name, firstSeq: Number(seq), firstAt: Number(at), bytes: Number(size) });
    }
    const last = segments.at(-1);
    if (last === undefined) return { segments, nextSeq: 1, lastAt: 0, torn: false };
    const text = yield* fs.readFileString(`${unitDir}/${last.name}`);
    const newest = parseLines(text).at(-1);
    return {
      segments,
      nextSeq: newest === undefined ? last.firstSeq : newest.seq + 1,
      lastAt: newest?.at ?? last.firstAt,
      torn: text !== "" && !text.endsWith("\n"),
    };
  });

  /** Runs `use` alone with the unit's ring. */
  const withUnit = <A, E>(unitId: string, use: (unit: UnitRing) => Effect.Effect<A, E>) =>
    locks.withKey(
      unitId,
      Effect.gen(function* () {
        const known = units.get(unitId);
        if (known !== undefined) return yield* use(known);
        const opening = UNIT_DIR.test(unitId)
          ? failing(unitId, "open")(open(unitId))
          : ConsoleRingError.make({ unitId, operation: "open", detail: "invalid unit id" });
        const unit = yield* Effect.match(opening, {
          onSuccess: (opened): UnitRing => opened,
          onFailure: (broken) => ({ segments: [], nextSeq: 1, lastAt: 0, torn: false, broken }),
        });
        units.set(unitId, unit);
        return yield* use(unit);
      }),
    );

  const pathOf = (unitId: string, { name }: Segment) => `${dir}/${unitId}/${name}`;

  const roll = Effect.fnUntraced(function* (
    unitId: string,
    unit: UnitRing,
    { seq, at }: { readonly seq: number; readonly at: number },
  ) {
    const name = `${pad(seq)}-${pad(at)}.jsonl`;
    const segment: Segment = { name, firstSeq: seq, firstAt: at, bytes: 0 };
    yield* fs.writeFile(pathOf(unitId, segment), new Uint8Array(), { flag: "a" });
    unit.segments.push(segment);
    unit.torn = false;
    return segment;
  });

  const persist = Effect.fnUntraced(function* (
    unitId: string,
    unit: UnitRing,
    lines: Arr.NonEmptyReadonlyArray<ConsoleLine>,
  ) {
    const records = yield* Effect.forEach(lines, (line) => encodeLine(line), { concurrency: 1 });
    const bytes = encoder.encode(`${records.join("\n")}\n`);
    const last = unit.segments.at(-1);
    const hasRoom =
      last !== undefined &&
      !unit.torn &&
      (last.bytes === 0 || last.bytes + bytes.length <= segmentBytes);
    const segment = hasRoom ? last : yield* roll(unitId, unit, lines[0]);
    unit.torn = true;
    yield* fs.writeFile(pathOf(unitId, segment), bytes, { flag: "a" });
    unit.torn = false;
    segment.bytes += bytes.length;
  });

  const pruneUnit = Effect.fnUntraced(function* (unitId: string, unit: UnitRing, now: number) {
    const cutoff = now - RETENTION_MS;
    const { segments } = unit;
    const isIdle = unit.lastAt < cutoff;
    // An empty segment keeps the number the next line gets.
    if (isIdle && (segments.at(-1)?.bytes ?? 0) > 0) {
      yield* roll(unitId, unit, { seq: unit.nextSeq, at: now });
    }
    for (;;) {
      const [oldest, next] = segments;
      if (oldest === undefined || next === undefined) return;
      const total = Arr.reduce(segments, 0, (sum, { bytes }) => sum + bytes);
      if (!isIdle && total <= maxBytes && next.firstAt >= cutoff) return;
      yield* fs.remove(pathOf(unitId, oldest), { force: true });
      segments.shift();
    }
  });

  /** Numbers the lines, and answers them with the failure when the disk refuses them. */
  const append = Effect.fnUntraced(function* (unitId: string, drafts: ReadonlyArray<LineDraft>) {
    const at = yield* Clock.currentTimeMillis;
    return yield* withUnit(
      unitId,
      Effect.fnUntraced(function* (unit) {
        const lines = Arr.map(drafts, (draft, index): ConsoleLine => ({
          ...draft,
          at,
          seq: unit.nextSeq + index,
        }));
        unit.nextSeq += lines.length;
        unit.lastAt = at;
        if (unit.broken !== undefined || !Arr.isReadonlyArrayNonEmpty(lines)) {
          return { lines, failure: unit.broken };
        }
        const failure = yield* persist(unitId, unit, lines).pipe(
          Effect.andThen(pruneUnit(unitId, unit, at)),
          failing(unitId, "append"),
          Effect.match({ onFailure: (error) => error, onSuccess: () => undefined }),
        );
        return { lines, failure };
      }),
    );
  });

  interface Wanted {
    readonly first: number;
    readonly last?: number | null;
    /** Which of more lines than `limit` to answer. */
    readonly keep: "oldest" | "newest";
    readonly limit: number;
    readonly matches?: Matches;
  }

  /** Reads lines, oldest first, from no more segments than it takes to find `limit`. */
  const read = (unitId: string, { first, last, keep, limit, matches = () => true }: Wanted) =>
    withUnit(
      unitId,
      Effect.fnUntraced(
        function* (unit) {
          if (unit.broken !== undefined) return yield* unit.broken;
          const now = yield* Clock.currentTimeMillis;
          yield* pruneUnit(unitId, unit, now);
          const lastSeq = unit.nextSeq - 1;
          const end = Math.min(last ?? lastSeq, lastSeq);
          const { segments } = unit;
          const overlapping = segments.filter(
            ({ firstSeq }, index) =>
              firstSeq <= end && (segments[index + 1]?.firstSeq ?? Infinity) > first,
          );
          const lines: Array<ConsoleLine> = [];
          for (const segment of keep === "oldest" ? overlapping : overlapping.toReversed()) {
            const text = yield* fs.readFileString(pathOf(unitId, segment));
            const found = Arr.filter(
              parseLines(text),
              (line) =>
                line.seq >= first &&
                line.seq <= end &&
                line.at >= now - RETENTION_MS &&
                matches(line),
            );
            if (keep === "oldest") lines.push(...found);
            else lines.unshift(...found);
            if (lines.length >= limit) break;
          }
          const kept = keep === "oldest" ? Arr.take(lines, limit) : Arr.takeRight(lines, limit);
          return { lines: kept, lastSeq, end };
        },
        failing(unitId, "read"),
      ),
    );

  /** Up to `limit` lines with a `seq` above `afterSeq`, oldest first. */
  const readAfter = (unitId: string, afterSeq: number, limit = DEFAULT_PAGE_LIMIT) =>
    Effect.map(
      read(unitId, { first: afterSeq + 1, keep: "oldest", limit: bounded(limit) }),
      ({ lines, lastSeq }): Page => ({
        lines,
        lastSeq,
        truncated: afterSeq < lastSeq && lines[0]?.seq !== afterSeq + 1,
      }),
    );

  /** The newest lines of a range, oldest first, and whether earlier ones are left out. */
  const readRange = (
    unitId: string,
    { firstSeq, lastSeq }: { readonly firstSeq: number; readonly lastSeq: number | null },
    limit = DEFAULT_PAGE_LIMIT,
  ) =>
    Effect.map(
      read(unitId, { first: firstSeq, last: lastSeq, keep: "newest", limit: bounded(limit) }),
      ({ lines, end }) => ({
        lines,
        truncated: lines[0] !== undefined && lines[0].seq > firstSeq,
        /** False once every line of the range is gone. */
        available: lines[0] !== undefined || firstSeq > end,
      }),
    );

  const lastMatching = (unitId: string, first: number, matches: Matches) =>
    Effect.map(read(unitId, { first, keep: "newest", limit: 1, matches }), ({ lines }) => lines[0]);

  const firstMatching = (unitId: string, first: number, matches: Matches) =>
    Effect.map(read(unitId, { first, keep: "oldest", limit: 1, matches }), ({ lines }) => lines[0]);

  /** The oldest line still kept, `null` when none is. */
  const oldestKept = (unitId: string) =>
    Effect.map(
      firstMatching(unitId, 1, () => true),
      (line) => line ?? null,
    );

  const lastSeq = (unitId: string) => withUnit(unitId, (unit) => Effect.succeed(unit.nextSeq - 1));

  /**
   * Drops what is too old, and every ring whose unit is not in `live`. Returns how many rings went.
   * It asks `live` only after listing them, so a unit made meanwhile keeps its ring.
   */
  const sweep = Effect.fnUntraced(function* <E, R>(live: Effect.Effect<ReadonlySet<string>, E, R>) {
    const listing = Effect.flatMap(fs.exists(dir), (exists) =>
      exists ? fs.readDirectory(dir) : Effect.succeed([]),
    );
    const names = yield* failing("every unit", "sweep")(listing);
    const keep = yield* live;
    const [gone, kept] = [
      Arr.filter(names, (name) => UNIT_DIR.test(name) && !keep.has(name)),
      Arr.filter(names, (name) => UNIT_DIR.test(name) && keep.has(name)),
    ];
    const now = yield* Clock.currentTimeMillis;
    for (const unitId of kept) {
      yield* withUnit(unitId, (unit) => failing(unitId, "prune")(pruneUnit(unitId, unit, now)));
    }
    for (const unitId of gone) {
      const remove = fs.remove(`${dir}/${unitId}`, { recursive: true, force: true });
      yield* locks.withKey(unitId, failing(unitId, "remove")(remove));
      units.delete(unitId);
    }
    return gone.length;
  });

  return { append, readAfter, readRange, lastMatching, firstMatching, oldestKept, lastSeq, sweep };
});
