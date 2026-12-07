/** The severity toggles and day grouping of Node › Logs. */
import type { Schemas } from "../api/client.ts";
import { LOG_LEVELS, type LogLevel } from "../api/system.ts";
import { dayHeading, type DayHeading } from "../ui/Time.tsx";

type Levels = ReadonlyArray<LogLevel>;

const isAll = (levels: Levels) => levels.length === LOG_LEVELS.length;

/** `level` turned on or off, in `LOG_LEVELS` order; turning the last visible one off shows every line. */
const toggled = (levels: Levels, level: LogLevel, visible: Levels = LOG_LEVELS): Levels => {
  const next = levels.includes(level)
    ? levels.filter((kept) => kept !== level)
    : LOG_LEVELS.filter((kept) => kept === level || levels.includes(kept));
  return next.some((kept) => visible.includes(kept)) ? next : LOG_LEVELS;
};

/** Shows `level` alone, or every level again when it already was alone. */
const soloed = (levels: Levels, level: LogLevel): Levels =>
  levels.length === 1 && levels[0] === level ? LOG_LEVELS : [level];

/**
 * What a click on `level`'s toggle leaves shown: `detail` counts the clicks in a row, so the
 * second of a double-click solos from `before`, the levels its first click toggled.
 */
export const afterClick = (
  levels: Levels,
  before: Levels,
  level: LogLevel,
  detail: number,
  visible: Levels = LOG_LEVELS,
): Levels => {
  if (detail === 2) return soloed(before, level);
  return detail > 2 ? levels : toggled(levels, level, visible);
};

export const isFiltered = (levels: Levels, search: string) => !isAll(levels) || search !== "";

type LogEntry = Schemas["SystemLogEntry"];

export interface LogDayGroup {
  readonly key: string;
  readonly heading: DayHeading | null;
  readonly rows: Array<{ readonly entry: LogEntry; readonly key: string }>;
}

/** Groups log lines by calendar day so previous-day dividers stay sticky across their whole day. */
export const groupLogDays = (
  entries: ReadonlyArray<LogEntry>,
  reference: number,
): ReadonlyArray<LogDayGroup> => {
  const seen = new Map<string, number>();
  const groups: Array<LogDayGroup> = [];
  for (const entry of entries) {
    const count = seen.get(entry.raw) ?? 0;
    seen.set(entry.raw, count + 1);
    const row = { entry, key: `${count}:${entry.raw}` };
    const day = entry.timestamp === null ? null : dayHeading(entry.timestamp, reference);
    const last = groups.at(-1);
    if (last !== undefined && (day === null || last.key === day.key)) {
      last.rows.push(row);
      continue;
    }
    const showHeading = day !== null && (groups.length > 0 || !day.isToday);
    groups.push({
      key: day?.key ?? `undated-${groups.length}`,
      heading: showHeading ? day : null,
      rows: [row],
    });
  }
  return groups;
};
