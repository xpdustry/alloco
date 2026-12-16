import { useSyncExternalStore } from "react";

import { cn } from "./cn.ts";
import { Popover, PopoverContent, PopoverTrigger } from "./shadcn/popover.tsx";
import { Tooltip } from "./Tooltip.tsx";

const TICK_MS = 15_000;
const listeners = new Set<() => void>();
let now = Date.now();
let timer: ReturnType<typeof setInterval> | undefined;

const tick = () => {
  now = Date.now();
  for (const notify of listeners) notify();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  if (timer === undefined) {
    now = Date.now();
    timer = setInterval(tick, TICK_MS);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
};

export const useNow = () => useSyncExternalStore(subscribe, () => now);

const UNITS: ReadonlyArray<readonly [Intl.RelativeTimeFormatUnit, number]> = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "short" });
const absolute = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "medium" });

const MINUTE = ["minute", 60_000] as const;

/** Shared clock lags by up to one tick; clamp small offsets to "now" instead of "in X seconds". */
const SKEW_MS = TICK_MS;

const unitFor = (delta: number) => UNITS.find(([, size]) => Math.abs(delta) >= size) ?? MINUTE;

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const thisYear = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
const otherYear = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
});
const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "short" });

export interface DayHeading {
  readonly key: string;
  readonly label: string;
  readonly date: string;
  readonly isToday: boolean;
}

/** Calendar day label for a timestamp relative to `reference`: Today, Yesterday, or `4 Dec · Fri`. */
export const dayHeading = (at: string, reference: number): DayHeading | null => {
  const parsed = Date.parse(at);
  if (!Number.isFinite(parsed)) return null;
  const day = new Date(parsed);
  const nowDate = new Date(reference);
  const key = day.toDateString();
  const date = (day.getFullYear() === nowDate.getFullYear() ? thisYear : otherYear).format(day);
  if (key === nowDate.toDateString()) return { key, label: "Today", date, isToday: true };
  if (key === new Date(reference - DAY_MS).toDateString()) {
    return { key, label: "Yesterday", date, isToday: false };
  }
  return { key, label: date, date: weekday.format(day), isToday: false };
};

/** Formats relative times within 7 days and calendar dates beyond; avoids Intl short style's trailing periods ("3 hr. ago"). */
export const formatRelative = (at: string, reference: number): string => {
  const delta = Date.parse(at) - reference;
  if (!Number.isFinite(delta)) return "unknown";
  if (Math.abs(delta) > WEEK_MS) {
    const sameYear = new Date(at).getFullYear() === new Date(reference).getFullYear();
    return (sameYear ? thisYear : otherYear).format(Date.parse(at));
  }
  if (Math.abs(delta) < 45_000) return delta > SKEW_MS ? "in a moment" : "just now";
  const [unit, size] = unitFor(delta);
  return relative.format(Math.round(delta / size), unit).replaceAll(".", "");
};

export const formatAbsolute = (at: string): string => {
  const parsed = Date.parse(at);
  return Number.isFinite(parsed) ? absolute.format(parsed) : at;
};

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export const formatUptime = (startedAt: string, reference: number): string => {
  const up = Math.max(0, reference - Date.parse(startedAt));
  if (!Number.isFinite(up)) return "–";
  if (up < MINUTE_MS) return "<1m";
  if (up < HOUR_MS) return `${Math.floor(up / MINUTE_MS)}m`;
  if (up < 2 * DAY_MS) return `${Math.floor(up / HOUR_MS)}h`;
  return `${Math.floor(up / DAY_MS)}d`;
};

export const formatDuration = (since: string, untilMs: number): string => {
  const start = Date.parse(since);
  if (!Number.isFinite(start)) return "unknown";
  const ms = Math.max(0, Math.round(untilMs - start));
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  if (seconds < 86_400) {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`;
  }
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const label = `${days} day${days === 1 ? "" : "s"}`;
  return hours === 0 ? label : `${label} ${hours} h`;
};

export function Duration({
  since,
  className,
}: {
  readonly since: string;
  readonly className?: string;
}) {
  const reference = useNow();
  return (
    <Tooltip content={`Started ${formatAbsolute(since)}`}>
      <time dateTime={since} className={cn(HOVERABLE, className)}>
        {formatDuration(since, reference)}
      </time>
    </Tooltip>
  );
}

export function Time({
  at,
  exact = false,
  className,
}: {
  readonly at: string;
  /** Also show the instant as written, to the millisecond, below the date. */
  readonly exact?: boolean;
  readonly className?: string;
}) {
  const reference = useNow();
  const date = formatAbsolute(at);
  const relative = formatRelative(at, reference);
  const time = (
    <time dateTime={at} className={cn(HOVERABLE, className)}>
      {relative}
    </time>
  );
  if (!exact) return <Tooltip content={date}>{time}</Tooltip>;
  return (
    <Popover>
      <PopoverTrigger openOnHover aria-label={`Show exact time: ${relative}`}>
        {time}
      </PopoverTrigger>
      <PopoverContent side="top" className="w-auto gap-1 px-3 py-2 text-xs" aria-label="Exact time">
        {date}
        {date !== at ? <span className="font-mono text-2xs opacity-80">{at}</span> : null}
      </PopoverContent>
    </Popover>
  );
}

const HOVERABLE =
  "cursor-help tabular-nums whitespace-nowrap underline decoration-muted-foreground/50 decoration-dotted underline-offset-4";

const CLOCKS = {
  minutes: new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" }),
  seconds: new Intl.DateTimeFormat("en-GB", { timeStyle: "medium" }),
} as const;

export function Clock({
  at,
  precision = "minutes",
  className,
}: {
  readonly at: string;
  readonly precision?: keyof typeof CLOCKS;
  readonly className?: string;
}) {
  const parsed = Date.parse(at);
  return (
    <time dateTime={at} className={cn("font-mono tabular-nums", className)}>
      {Number.isFinite(parsed) ? CLOCKS[precision].format(parsed) : at}
    </time>
  );
}
