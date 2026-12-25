/**
 * One page of alloco's own log, newest first, read straight from its rotated files. Each line is
 * read as the JSON `@alloco/core/observability/Logger.ts` writes; a torn one, or one without a timestamp, is
 * skipped.
 *
 * A cursor names the page's oldest line by its millisecond, a hash of its text, and which of the
 * lines sharing both it is, counted from the newest. Lines appended later and rotation leave it
 * where it was; a cursor whose line has rotated away reads on from the lines logged before its
 * millisecond, which is nothing once rotation has taken every older one too.
 */
import { System } from "@alloco/contract";
import * as LogFile from "@alloco/runtime/host/LogFile.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

export interface Query {
  readonly limit?: number | undefined;
  readonly levels?: ReadonlyArray<System.SystemLogLevel> | undefined;
  readonly search?: string | undefined;
  readonly before?: string | undefined;
}

/** Yield back to the event loop every batch so reading a full 30 MiB log never stalls SSE/HTTP. */
const YIELD_EVERY = 2_000;

type Bucket = keyof System.SystemLogCounts;

const BUCKET_OF_LEVEL: Readonly<Record<System.SystemLogLevel, Bucket>> = {
  DEBUG: "debug",
  INFO: "info",
  WARN: "warn",
  ERROR: "error",
};

const bucketOf = (level: string | null): Bucket => {
  if (level === "TRACE" || level === "DEBUG") return "debug";
  if (level === "WARN") return "warn";
  return level === "ERROR" || level === "FATAL" ? "error" : "info";
};

const encodeJson = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown));

/** What a parsed line holds as text: decoded from JSON, it always encodes back. */
const textOf = (value: unknown): string => {
  if (Predicate.isString(value)) return value;
  if (Array.isArray(value)) return Arr.join(Arr.map(value, textOf), " ");
  return value === undefined ? "" : Option.getOrElse(encodeJson(value), () => "");
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const annotationsOf = (parsed: Record<string, unknown>): Record<string, unknown> | null => {
  const raw = parsed["annotations"];
  if (!isPlainRecord(raw)) return null;
  return Object.keys(raw).length === 0 ? null : raw;
};

const causeOf = (parsed: Record<string, unknown>): string | null =>
  parsed["cause"] === undefined || parsed["cause"] === null ? null : textOf(parsed["cause"]);

const levelOf = (parsed: Record<string, unknown>): string | null =>
  typeof parsed["level"] === "string" ? parsed["level"] : null;

const entryOf = (raw: string, parsed: Record<string, unknown>): System.SystemLogEntry => ({
  timestamp: typeof parsed["timestamp"] === "string" ? parsed["timestamp"] : null,
  level: levelOf(parsed),
  message: textOf(parsed["message"]),
  annotations: annotationsOf(parsed),
  cause: causeOf(parsed),
  raw,
});

const holds = (text: string, needle: string) => Str.toLowerCase(text).includes(needle);

const matchesNeedle = (raw: string, parsed: Record<string, unknown>, needle: string): boolean => {
  if (holds(raw, needle) || holds(textOf(parsed["message"]), needle)) return true;
  const cause = causeOf(parsed);
  if (cause !== null && holds(cause, needle)) return true;
  return Object.entries(annotationsOf(parsed) ?? {}).some(
    ([key, value]) => holds(key, needle) || holds(textOf(value), needle),
  );
};

/** 32-bit FNV-1a: tells apart lines logged in the same millisecond, nothing more. */
const fnv1a = (text: string): string => {
  let hash = 0x81_1c_9d_c5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01_00_01_93);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
};

/** The whole lines logged in one millisecond back to back, newest first; hashed when asked. */
interface Run {
  readonly millis: number;
  readonly raws: Array<string>;
  readonly hashes: Array<string | undefined>;
}

interface Line {
  readonly raw: string;
  readonly parsed: Record<string, unknown>;
  readonly run: Run;
  readonly index: number;
}

interface Anchor {
  readonly millis: number;
  readonly hash: string;
  readonly occurrence: number;
}

const hashAt = (run: Run, index: number): string => {
  const known = run.hashes[index];
  if (known !== undefined) return known;
  const hash = fnv1a(run.raws[index] ?? "");
  run.hashes[index] = hash;
  return hash;
};

/** Which of its run's lines with the same hash a line is, from 1 at the newest. */
const occurrenceOf = (run: Run, index: number): number => {
  const hash = hashAt(run, index);
  let occurrence = 0;
  for (let at = 0; at <= index; at += 1) {
    if (hashAt(run, at) === hash) occurrence += 1;
  }
  return occurrence;
};

const cursorOf = ({ run, index }: Line): string =>
  `${run.millis}|${hashAt(run, index)}|${occurrenceOf(run, index)}`;

/** The contract checked its shape: a cursor that still fails to parse matches no line. */
const anchorOf = (cursor: string): Anchor => {
  const [millis, hash = "", occurrence = ""] = Str.split(cursor, "|");
  return { millis: Number(millis), hash, occurrence: Number(occurrence) };
};

const isAnchor = ({ run, index }: Line, anchor: Anchor): boolean =>
  run.millis === anchor.millis &&
  hashAt(run, index) === anchor.hash &&
  occurrenceOf(run, index) === anchor.occurrence;

interface Page {
  readonly lines: Array<Line>;
  more: boolean;
}

const emptyPage = (): Page => ({ lines: [], more: false });

interface ScanState {
  readonly limit: number;
  readonly levels: ReadonlySet<Bucket>;
  readonly needle: string;
  readonly anchor: Anchor | undefined;
  readonly counts: Record<Bucket, number>;
  /** Lines past the anchor, or every line without one. */
  readonly after: Page;
  /** Lines logged before the anchor's millisecond, should the anchor have rotated away. */
  readonly older: Page;
  passed: boolean;
  run: Run;
  scanned: number;
}

const push = (page: Page, line: Line, limit: number) => {
  if (page.lines.length < limit) page.lines.push(line);
  else page.more = true;
};

const place = (state: ScanState, line: Line) => {
  const anchor = state.anchor;
  if (anchor === undefined || state.passed) {
    push(state.after, line, state.limit);
  } else if (isAnchor(line, anchor)) {
    state.passed = true;
  } else if (line.run.millis < anchor.millis) {
    push(state.older, line, state.limit);
  }
};

/** Files the line in its run whether or not it matches, so cursors ignore every filter. */
const enter = (state: ScanState, raw: string, parsed: Record<string, unknown>, millis: number) => {
  if (state.run.millis !== millis) state.run = { millis, raws: [], hashes: [] };
  const index = state.run.raws.push(raw) - 1;
  return { raw, parsed, run: state.run, index };
};

const visit = (state: ScanState, raw: string) => {
  const parsed = LogFile.parseLine(raw);
  if (parsed === undefined || typeof parsed["timestamp"] !== "string") return;
  const millis = Date.parse(parsed["timestamp"]);
  if (Number.isNaN(millis)) return;
  const line = enter(state, raw, parsed, millis);
  if (state.needle !== "" && !matchesNeedle(raw, parsed, state.needle)) return;
  const bucket = bucketOf(levelOf(parsed));
  state.counts[bucket] += 1;
  if (state.levels.has(bucket)) place(state, line);
};

/** One file's lines, last first. */
const scanFile = Effect.fn("LogScan.scanFile")(function* (text: string, state: ScanState) {
  let end = text.length;
  while (end > 0) {
    const newline = text.lastIndexOf("\n", end - 1);
    const raw = text.slice(newline + 1, end);
    end = newline;
    state.scanned += 1;
    if (state.scanned % YIELD_EVERY === 0) yield* Effect.yieldNow;
    visit(state, raw);
  }
});

const stateOf = (query: Query): ScanState => ({
  limit: query.limit ?? System.DEFAULT_SYSTEM_LOG_LIMIT,
  levels: new Set(
    Arr.map(query.levels ?? System.SystemLogLevel.literals, (level) => BUCKET_OF_LEVEL[level]),
  ),
  needle: Str.toLowerCase(Str.trim(query.search ?? "")),
  anchor: query.before === undefined ? undefined : anchorOf(query.before),
  counts: { debug: 0, info: 0, warn: 0, error: 0 },
  after: emptyPage(),
  older: emptyPage(),
  passed: false,
  run: { millis: Number.NaN, raws: [], hashes: [] },
  scanned: 0,
});

/**
 * The page `query` asks of `texts`, the rotated files oldest first: one yielding pass from the
 * newest line counts every match and keeps the page, materializing wire entries only for it.
 */
export const page = Effect.fn("LogScan.page")(function* (
  texts: ReadonlyArray<string>,
  query: Query,
) {
  const state = stateOf(query);
  for (const text of Arr.reverse(texts)) {
    yield* scanFile(text, state);
  }
  const found = state.anchor === undefined || state.passed ? state.after : state.older;
  const last = Arr.last(found.lines);
  const response: System.SystemLogsResponse = {
    entries: Arr.map(found.lines, (line) => entryOf(line.raw, line.parsed)),
    counts: { ...state.counts },
    nextCursor: found.more && Option.isSome(last) ? cursorOf(last.value) : null,
  };
  return response;
});
