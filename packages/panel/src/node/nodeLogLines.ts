import type { System } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

export type LogLevel = System.SystemLogLevel;
type Entry = System.SystemLogEntry;
type Levels = readonly [LogLevel, ...ReadonlyArray<LogLevel>];

export const LOG_LEVELS: Levels = ["DEBUG", "INFO", "WARN", "ERROR"];

const isSome = (levels: ReadonlyArray<LogLevel>): levels is Levels => levels.length > 0;

const toggled = (levels: Levels, level: LogLevel, available: ReadonlyArray<LogLevel>): Levels => {
  const next = LOG_LEVELS.filter((each) =>
    each === level ? !levels.includes(each) : levels.includes(each),
  );
  return isSome(next) && next.some((each) => available.includes(each)) ? next : LOG_LEVELS;
};

const soloed = (levels: Levels, level: LogLevel): Levels =>
  levels.length === 1 && levels[0] === level ? LOG_LEVELS : [level];

export const levelsAfterClick = (options: {
  readonly levels: Levels;
  readonly before: Levels;
  readonly level: LogLevel;
  readonly clickCount: number;
  readonly available: ReadonlyArray<LogLevel>;
}): Levels => {
  const { levels, before, level, clickCount, available } = options;
  if (clickCount === 2) return soloed(before, level);
  return clickCount > 2
    ? levels
    : toggled(levels, level, available.length === 0 ? LOG_LEVELS : available);
};

export const isFilteredLog = (levels: Levels, search: string) =>
  levels.length !== LOG_LEVELS.length || Str.isNonEmpty(search);

const DAY = { locale: "en-GB", day: "numeric", month: "short" } as const;

export const timeOf = ({ timestamp }: Entry): DateTime.Utc | null =>
  timestamp === null ? null : Option.getOrNull(DateTime.make(timestamp));

const dayKey = (at: DateTime.Utc) =>
  DateTime.formatLocal(at, { locale: "en-CA", dateStyle: "short" });

export interface DayHeading {
  readonly key: string;
  readonly label: string;
  readonly date: string;
}

const dayHeading = (at: DateTime.Utc, now: DateTime.Utc): DayHeading => {
  const key = dayKey(at);
  const date = DateTime.formatLocal(
    at,
    key.slice(0, 4) === dayKey(now).slice(0, 4) ? DAY : { ...DAY, year: "numeric" },
  );
  if (key === dayKey(now)) return { key, label: "Today", date };
  return key === dayKey(DateTime.subtract(now, { days: 1 }))
    ? { key, label: "Yesterday", date }
    : { key, label: date, date: DateTime.formatLocal(at, { locale: "en-GB", weekday: "short" }) };
};

export interface LogDay<Row = Entry> {
  readonly key: string;
  readonly heading: DayHeading | null;
  readonly rows: ReadonlyArray<{ readonly key: string; readonly entry: Row }>;
}

/** Groups rows, newest first, by day. The first day needs a heading only when it is not today. */
export const daysOf = <Row>(
  rows: ReadonlyArray<Row>,
  options: {
    readonly now: DateTime.Utc;
    readonly keyOf: (row: Row) => string;
    readonly timeOf: (row: Row) => DateTime.Utc | null;
  },
): ReadonlyArray<LogDay<Row>> => {
  const { now, keyOf } = options;
  const today = dayKey(now);
  const seen = new Map<string, number>();
  const days: Array<{
    key: string;
    heading: DayHeading | null;
    rows: Array<{ readonly key: string; readonly entry: Row }>;
  }> = [];
  for (const entry of rows) {
    const key = keyOf(entry);
    const repeat = seen.get(key) ?? 0;
    seen.set(key, repeat + 1);
    const row = { key: `${repeat}:${key}`, entry };
    const at = options.timeOf(entry);
    const heading = at === null ? null : dayHeading(at, now);
    const last = days.at(-1);
    if (last !== undefined && (heading === null || last.key === heading.key)) {
      last.rows.push(row);
    } else {
      days.push({
        key: heading?.key ?? "undated",
        heading: days.length === 0 && heading?.key === today ? null : heading,
        rows: [row],
      });
    }
  }
  return days;
};

export const logDaysOf = (entries: ReadonlyArray<Entry>, now: DateTime.Utc) =>
  daysOf(entries, { now, keyOf: ({ raw }) => raw, timeOf });

export const statusTone = (status: number) => {
  if (status >= 500) return "text-destructive-foreground";
  if (status >= 400) return "text-warning-foreground";
  if (status >= 300) return "text-info-foreground";
  return status >= 200 ? "text-success-foreground" : "";
};

export const clockTime = (at: DateTime.Utc) =>
  DateTime.formatLocal(at, {
    locale: "en-GB",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

export type LogPair = readonly [name: string, value: string];

export const TRAILING: ReadonlySet<string> = new Set(["requestId", "fiberId"]);

const Json = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeUnknownOption(Json);
const decodeJson = Schema.decodeUnknownOption(Json);

const shown = (value: unknown) =>
  typeof value === "string" ? value : Option.getOrElse(encodeJson(value), () => String(value));

export const annotationsOf = ({ annotations }: Entry): ReadonlyArray<LogPair> =>
  Object.entries(annotations ?? {})
    .filter(([, value]) => value !== null)
    .toSorted(([a], [b]) => Number(TRAILING.has(a)) - Number(TRAILING.has(b)))
    .map(([name, value]) => [name, shown(value)]);

const PARSED = new Set(["message", "level", "timestamp", "annotations", "cause"]);

const isBlank = (value: unknown) =>
  value === null ||
  value === undefined ||
  value === "" ||
  (typeof value === "object" && Object.keys(value).length === 0);

export const contextOf = ({ raw }: Entry): ReadonlyArray<LogPair> => {
  const line = Option.getOrNull(decodeJson(raw));
  return typeof line !== "object" || line === null || Array.isArray(line)
    ? []
    : Object.entries(line)
        .filter(([name, value]) => !PARSED.has(name) && !isBlank(value))
        .map(([name, value]) => [name, shown(value)]);
};

export interface LoggedRequest {
  readonly method: string;
  readonly path: string;
  readonly status: number | null;
  readonly durationMs: number | null;
}

const numberOr = (value: unknown) => (typeof value === "number" ? value : null);

export const requestOf = ({ message, annotations }: Entry): LoggedRequest | null => {
  const { method, path, status, durationMs } = annotations ?? {};
  return message === "http.request" && typeof method === "string" && typeof path === "string"
    ? { method, path, status: numberOr(status), durationMs: numberOr(durationMs) }
    : null;
};

export const levelOf = ({ level }: Entry): LogLevel => {
  if (level === "TRACE" || level === "DEBUG") return "DEBUG";
  if (level === "WARN") return "WARN";
  return level === "ERROR" || level === "FATAL" ? "ERROR" : "INFO";
};

export const markedText = (text: string, search: string) => {
  if (Str.isEmpty(search)) return [{ at: 0, text, matches: false }];
  const lower = text.toLowerCase();
  const target = search.toLowerCase();
  const pieces: Array<{ at: number; text: string; matches: boolean }> = [];
  let from = 0;
  for (let at = lower.indexOf(target); at !== -1; at = lower.indexOf(target, from)) {
    if (at > from) pieces.push({ at: from, text: text.slice(from, at), matches: false });
    from = at + target.length;
    pieces.push({ at, text: text.slice(at, from), matches: true });
  }
  if (from < text.length) pieces.push({ at: from, text: text.slice(from), matches: false });
  return pieces;
};
