import * as Arr from "effect/Array";
import * as Record from "effect/Record";
import * as Str from "effect/String";

/* Linux cgroup v2 interface files (Documentation/admin-guide/cgroup-v2.rst). */

const lines = (text: string) =>
  Arr.filter(Arr.map(Str.split(text, "\n"), Str.trim), Str.isNonEmpty);

const integer = (word: string | undefined): number | null => {
  if (word === undefined || !/^\d+$/u.test(word)) return null;
  return Number(word);
};

const keyed = (text: string): Readonly<Record<string, number>> =>
  Record.fromEntries(
    Arr.flatMap(lines(text), (line) => {
      const [key, value] = Str.split(line, " ");
      const parsed = integer(value);
      return key === undefined || parsed === null ? [] : [[key, parsed] as const];
    }),
  );

/** Parses `memory.max`, `memory.swap.max`, or `pids.max` (`"max"` for unlimited, `null` if unreadable). */
export const limit = (text: string): number | "max" | null => {
  const value = Str.trim(text);
  return value === "max" ? "max" : integer(value);
};

export const counter = (text: string): number | null => integer(Str.trim(text));

export interface CpuStat {
  readonly usageUsec: number;
  readonly userUsec: number;
  readonly systemUsec: number;
  readonly nrPeriods: number;
  readonly nrThrottled: number;
  readonly throttledUsec: number;
}

export const cpuStat = (text: string): CpuStat => {
  const fields = keyed(text);
  return {
    usageUsec: fields["usage_usec"] ?? 0,
    userUsec: fields["user_usec"] ?? 0,
    systemUsec: fields["system_usec"] ?? 0,
    nrPeriods: fields["nr_periods"] ?? 0,
    nrThrottled: fields["nr_throttled"] ?? 0,
    throttledUsec: fields["throttled_usec"] ?? 0,
  };
};

export interface MemoryEvents {
  readonly low: number;
  readonly high: number;
  readonly max: number;
  readonly oom: number;
  readonly oomKill: number;
}

export const memoryEvents = (text: string): MemoryEvents => {
  const fields = keyed(text);
  return {
    low: fields["low"] ?? 0,
    high: fields["high"] ?? 0,
    max: fields["max"] ?? 0,
    oom: fields["oom"] ?? 0,
    oomKill: fields["oom_kill"] ?? 0,
  };
};

export interface IoStat {
  readonly readBytes: number;
  readonly writeBytes: number;
}

/** Parses `io.stat` (`<major>:<minor> rbytes=… wbytes=…`), summing across devices. */
export const ioStat = (text: string): IoStat =>
  Arr.reduce(lines(text), { readBytes: 0, writeBytes: 0 }, (total, line) => {
    const fields = Record.fromEntries(
      Arr.flatMap(Arr.drop(Str.split(line, " "), 1), (pair) => {
        const [key, value] = Str.split(pair, "=");
        const parsed = integer(value);
        return key === undefined || parsed === null ? [] : [[key, parsed] as const];
      }),
    );
    return {
      readBytes: total.readBytes + (fields["rbytes"] ?? 0),
      writeBytes: total.writeBytes + (fields["wbytes"] ?? 0),
    };
  });

export const controllers = (text: string): ReadonlyArray<string> =>
  Arr.filter(Str.split(Str.trim(text), " "), Str.isNonEmpty);
