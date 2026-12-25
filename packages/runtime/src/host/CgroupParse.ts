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

/** `memory.stat`'s page cache the kernel can drop without swapping. */
export const inactiveFile = (text: string): number | null => keyed(text)["inactive_file"] ?? null;

export interface IoStat {
  readonly readBytes: number;
  readonly writeBytes: number;
}

/** Parses `io.stat` (`<major>:<minor> rbytes=… wbytes=…`) into each device's counters. */
export const ioStat = (text: string): ReadonlyMap<string, IoStat> =>
  new Map(
    Arr.flatMap(lines(text), (line) => {
      const [device, ...pairs] = Str.split(line, " ");
      const fields = Record.fromEntries(
        Arr.flatMap(pairs, (pair) => {
          const [key, value] = Str.split(pair, "=");
          const parsed = integer(value);
          return key === undefined || parsed === null ? [] : [[key, parsed] as const];
        }),
      );
      return device === undefined
        ? []
        : [[device, { readBytes: fields["rbytes"] ?? 0, writeBytes: fields["wbytes"] ?? 0 }]];
    }),
  );

/**
 * Sums devices, skipping the disks under another listed device. The kernel counts one write to a
 * RAID1 array on the array and again on each of its disks.
 */
export const totalIo = (
  devices: ReadonlyMap<string, IoStat>,
  disksUnder: (device: string) => Iterable<string>,
): IoStat => {
  const covered = new Set(
    Arr.flatMap(Arr.fromIterable(devices.keys()), (d) => Arr.fromIterable(disksUnder(d))),
  );
  return Arr.reduce(
    Arr.fromIterable(devices),
    { readBytes: 0, writeBytes: 0 },
    (total, [device, io]) =>
      covered.has(device)
        ? total
        : {
            readBytes: total.readBytes + io.readBytes,
            writeBytes: total.writeBytes + io.writeBytes,
          },
  );
};

export const controllers = (text: string): ReadonlyArray<string> =>
  Arr.filter(Str.split(Str.trim(text), " "), Str.isNonEmpty);
