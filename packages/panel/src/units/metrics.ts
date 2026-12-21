/**
 * Aggregates 2 s live samples and 1 min rollups into time-weighted buckets. Empty buckets stay null
 * (gaps, never zero), and cumulative network/disk rates reset across run boundaries.
 */
import { Bytes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { cores } from "../ui/Usage.tsx";
import { formatMemory } from "./telemetry.ts";

type Sample = Schemas["MetricSample"];
type Rollup = Schemas["MetricRollup"];

export const rates = (
  samples: ReadonlyArray<Sample>,
  pick: (sample: Sample) => number,
): Array<number | null> =>
  samples.map((sample, index) => {
    const previous = samples[index - 1];
    if (previous === undefined || previous.runId !== sample.runId) return null;
    const seconds = (Date.parse(sample.sampledAt) - Date.parse(previous.sampledAt)) / 1000;
    return seconds > 0 ? Math.max(0, (pick(sample) - pick(previous)) / seconds) : null;
  });

export type Range = "1m" | "1h" | "24h" | "7d";

interface RangeView {
  readonly value: Range;
  readonly label: string;
  readonly words: string;
  readonly seconds: number;
  readonly points: number;
}

/** Bucket widths never undercut the 2 s sample interval so live ranges do not show false gaps. */
export const RANGES: Readonly<Record<Range, RangeView>> = {
  "1m": { value: "1m", label: "1m", words: "the last minute", seconds: 60, points: 60 },
  "1h": { value: "1h", label: "1h", words: "the last hour", seconds: 3600, points: 120 },
  "24h": { value: "24h", label: "24h", words: "the last day", seconds: 86_400, points: 144 },
  "7d": { value: "7d", label: "7d", words: "the last week", seconds: 604_800, points: 168 },
};

const FIELDS = ["cpuCores", "memoryBytes", "rx", "tx", "read", "write"] as const;
type Field = (typeof FIELDS)[number];

export type MetricWindow = { readonly [F in Field]: ReadonlyArray<number | null> };

interface Reading {
  readonly start: number;
  readonly end: number;
  readonly values: { readonly [F in Field]: number | null };
}

const MINUTE_MS = 60_000;
const NANOS_PER_MINUTE = 60_000_000_000;

const sampleTimeCache = new WeakMap<Sample, number>();

const sampleTimeOf = (sample: Sample): number => {
  let time = sampleTimeCache.get(sample);
  if (time === undefined) {
    time = Date.parse(sample.sampledAt);
    sampleTimeCache.set(sample, time);
  }
  return time;
};

const sampleReadings = (
  samples: ReadonlyArray<Sample>,
  from = Number.NEGATIVE_INFINITY,
): ReadonlyArray<Reading> => {
  let startIndex = 0;
  if (Number.isFinite(from)) {
    // Live 1m charts only need the last ~35 samples; scanning from the tail avoids touching all 1,800.
    startIndex = samples.length;
    while (startIndex > 0) {
      const candidate = samples[startIndex - 1];
      if (candidate === undefined || sampleTimeOf(candidate) < from) break;
      startIndex -= 1;
    }
  }
  const result: Array<Reading> = [];
  for (let index = startIndex; index < samples.length; index += 1) {
    const sample = samples[index];
    if (sample === undefined) continue;
    const end = sampleTimeOf(sample);
    const previous = index > 0 ? samples[index - 1] : undefined;
    const seconds = previous === undefined ? 0 : (end - sampleTimeOf(previous)) / 1000;
    const rateOf = (pick: (each: Sample) => number) =>
      previous === undefined || previous.runId !== sample.runId || seconds <= 0
        ? null
        : Math.max(0, (pick(sample) - pick(previous)) / seconds);
    result.push({
      start: end - sample.intervalMs,
      end,
      values: {
        cpuCores: sample.cpuCores,
        memoryBytes: sample.memoryBytes,
        rx: rateOf((each) => each.rxBytesTotal),
        tx: rateOf((each) => each.txBytesTotal),
        read: rateOf((each) => each.readBytesTotal),
        write: rateOf((each) => each.writtenBytesTotal),
      },
    });
  }
  return result;
};

const rollupReading = (rollup: Rollup): Reading => {
  const start = Date.parse(rollup.bucket);
  return {
    start,
    end: start + MINUTE_MS,
    values: {
      cpuCores: rollup.cpuNanos / NANOS_PER_MINUTE,
      memoryBytes: rollup.memoryBytesMax,
      rx: rollup.rxBytes / 60,
      tx: rollup.txBytes / 60,
      read: rollup.readBytes / 60,
      write: rollup.writtenBytes / 60,
    },
  };
};

const rollupReadingsCache = new WeakMap<ReadonlyArray<Rollup>, ReadonlyArray<Reading>>();

const cachedRollups = (rollups: ReadonlyArray<Rollup>): ReadonlyArray<Reading> => {
  let parsed = rollupReadingsCache.get(rollups);
  if (parsed === undefined) {
    parsed = rollups.map(rollupReading);
    rollupReadingsCache.set(rollups, parsed);
  }
  return parsed;
};

/** Uses 2 s samples where available and clips the overlapping 1 min rollup at the oldest sample boundary to avoid double-counting. */
export const readingsOf = (
  metrics: {
    readonly samples: ReadonlyArray<Sample>;
    readonly rollups: ReadonlyArray<Rollup>;
  },
  /** Optional lower bound (epoch ms): drops readings ending before `from` to avoid scanning 7 d of rollups on short ranges. */
  from = Number.NEGATIVE_INFINITY,
): ReadonlyArray<Reading> => {
  const live = sampleReadings(metrics.samples, from);
  const firstSample = metrics.samples[0];
  const since =
    firstSample === undefined
      ? Number.POSITIVE_INFINITY
      : sampleTimeOf(firstSample) - firstSample.intervalMs;
  if (metrics.rollups.length === 0 || since <= from) return live;
  const parsedRollups = cachedRollups(metrics.rollups);
  const before: Array<Reading> = [];
  for (const reading of parsedRollups) {
    if (reading.end <= from) continue;
    if (reading.start >= since) continue;
    before.push(reading.end > since ? { ...reading, end: since } : reading);
  }
  return before.length === 0 ? live : [...before, ...live];
};

interface Tally {
  weight: number;
  total: number;
  max: number;
}

const tally = (): Tally => ({ weight: 0, total: 0, max: 0 });

const tallies = (points: number): Array<Record<Field, Tally>> =>
  Array.from({ length: points }, () => ({
    cpuCores: tally(),
    memoryBytes: tally(),
    rx: tally(),
    tx: tally(),
    read: tally(),
    write: tally(),
  }));

const tallyInto = (bucket: Record<Field, Tally>, reading: Reading, weight: number) => {
  for (const field of FIELDS) {
    const value = reading.values[field];
    if (value === null) continue;
    const into = bucket[field];
    into.weight += weight;
    into.total += value * weight;
    into.max = Math.max(into.max, value);
  }
};

/** Uses peak value for memory buckets and time-weighted mean for all other metrics. */
const settle = (field: Field, { weight, total, max }: Tally) => {
  if (weight === 0) return null;
  return field === "memoryBytes" ? max : total / weight;
};

export const windowOf = (
  readings: ReadonlyArray<Reading>,
  range: Range,
  end: number,
): MetricWindow => {
  const { seconds, points } = RANGES[range];
  const step = (seconds * 1000) / points;
  const from = end - seconds * 1000;
  const buckets = tallies(points);
  for (const reading of readings) {
    if (reading.end <= from || reading.start >= end) continue;
    const first = Math.max(0, Math.floor((reading.start - from) / step));
    const last = Math.min(points - 1, Math.ceil((reading.end - from) / step) - 1);
    for (let index = first; index <= last; index += 1) {
      const overlap =
        Math.min(reading.end, from + (index + 1) * step) -
        Math.max(reading.start, from + index * step);
      const bucket = buckets[index];
      if (overlap > 0 && bucket !== undefined) tallyInto(bucket, reading, overlap);
    }
  }
  const column = (field: Field) => buckets.map((bucket) => settle(field, bucket[field]));
  return {
    cpuCores: column("cpuCores"),
    memoryBytes: column("memoryBytes"),
    rx: column("rx"),
    tx: column("tx"),
    read: column("read"),
    write: column("write"),
  };
};

export interface Stat {
  readonly label: string;
  readonly value: string;
  readonly of: string;
  readonly part: number;
}

export interface Disk {
  readonly volumes: number;
  readonly used: number;
  readonly cap: number;
}

/** A scan that hit a limit returns partial byte counts. Never add those to a measured total. */
export const diskOf = (
  usages: ReadonlyArray<Schemas["VolumeUsage"] | undefined>,
): Disk | "incomplete" | null => {
  if (usages.some((usage) => usage?.unmeasured !== undefined)) return "incomplete";
  let used = 0;
  let cap = 0;
  for (const usage of usages) {
    if (usage === undefined) return null;
    used += usage.bytesUsed;
    cap += usage.capBytes;
  }
  return { volumes: usages.length, used, cap };
};

export const statsOf = (
  unit: Pick<Schemas["Unit"], "limits">,
  last: Sample | undefined,
  /** `null` when the volumes' usage cannot be read: the stat is left out. */
  disk: Disk | null,
): ReadonlyArray<Stat> => {
  const cpus = unit.limits.cpuMillis / 1000;
  const memory = unit.limits.memoryMiB * Bytes.MiB;
  const cpu = last === undefined ? null : last.cpuCores / cpus;
  return [
    {
      label: "CPU",
      value: cpu === null ? "–" : `${Math.round(cpu * 100)}%`,
      of: `of ${cores(cpus)}`,
      part: cpu ?? 0,
    },
    {
      label: "Memory",
      value: last === undefined ? "–" : formatMemory(last.memoryBytes),
      of: `of ${formatMemory(memory)}`,
      part: last === undefined ? 0 : last.memoryBytes / memory,
    },
    ...(disk === null
      ? []
      : [
          {
            label: "Disk",
            value: disk.volumes === 0 ? "–" : Bytes.format(disk.used),
            of: disk.volumes === 0 ? "no volumes" : `of ${Bytes.format(disk.cap)}`,
            part: disk.cap > 0 ? disk.used / disk.cap : 0,
          },
        ]),
  ];
};

export interface TimePoint {
  readonly at: number;
  readonly value: number | null;
}

export type MetricPoints = { readonly [F in Field]: ReadonlyArray<TimePoint> };

/** A sample further than this past the one before leaves a gap rather than a bridging line. */
const SAME_STRETCH_MS = 1_000;

const raw = (readings: ReadonlyArray<Reading>, from: number): MetricPoints => {
  const kept: Array<Reading | { readonly gap: number }> = [];
  let previous: Reading | undefined;
  for (const reading of readings) {
    if (reading.end < from) continue;
    if (previous !== undefined && reading.start - previous.end > SAME_STRETCH_MS)
      kept.push({ gap: previous.end + 1 }, { gap: reading.start });
    kept.push(reading);
    previous = reading;
  }
  const column = (field: Field) =>
    kept.map((reading) =>
      "gap" in reading
        ? { at: reading.gap, value: null }
        : { at: reading.end, value: reading.values[field] },
    );
  return {
    cpuCores: column("cpuCores"),
    memoryBytes: column("memoryBytes"),
    rx: column("rx"),
    tx: column("tx"),
    read: column("read"),
    write: column("write"),
  };
};

/** Bucket ends land on whole steps, so a new sample only ever changes the newest bucket. */
export const alignedEnd = (range: Range, end: number) => {
  const { seconds, points } = RANGES[range];
  const step = (seconds * 1000) / points;
  return Math.ceil(end / step) * step;
};

/**
 * What a range draws: the minute every sample as measured, on its own time, and longer ranges
 * their buckets at each bucket's middle.
 */
export const pointsOf = (
  readings: ReadonlyArray<Reading>,
  range: Range,
  end: number,
  /** How much older than the window the minute keeps, so its line enters from the left edge. */
  marginMs = 0,
): MetricPoints => {
  const { seconds, points } = RANGES[range];
  if (range === "1m") return raw(readings, end - seconds * 1000 - marginMs);
  const aligned = alignedEnd(range, end);
  const step = (seconds * 1000) / points;
  const from = aligned - seconds * 1000;
  const window = windowOf(readings, range, aligned);
  const column = (field: Field) =>
    window[field].map((value, index) => ({ at: from + (index + 0.5) * step, value }));
  return {
    cpuCores: column("cpuCores"),
    memoryBytes: column("memoryBytes"),
    rx: column("rx"),
    tx: column("tx"),
    read: column("read"),
    write: column("write"),
  };
};

export const hasPoints = (points: ReadonlyArray<TimePoint>) =>
  points.some((point) => point.value !== null);

/** The largest value measured at or after `from`, or 0. */
export const peakOf = (from: number, ...columns: ReadonlyArray<ReadonlyArray<TimePoint>>) => {
  let peak = 0;
  for (const column of columns)
    for (const point of column)
      if (point.at >= from && point.value !== null) peak = Math.max(peak, point.value);
  return peak;
};

const LADDER = [Bytes.KiB, Bytes.MiB, Bytes.GiB, Bytes.TiB].flatMap((unit) =>
  [1, 2, 5, 10, 20, 50, 100, 200, 500].map((step) => step * unit),
);

const stepAbove = (value: number) => LADDER.find((step) => step >= value) ?? value;

/** Room left above the peak, so the line never runs along the top edge. */
const HEADROOM = 1.2;

/** A rate chart's ceiling: the first 1-2-5 step (1 KiB/s at least) with room above the peak. */
export const ceilingOf = (peak: number) => stepAbove(peak * HEADROOM);

/** Dropping takes more room than rising, so a value near a step does not flap the scale. */
const DROP_HEADROOM = 1 / 0.6;

/**
 * Rises at once to fit `peak`; drops only to a step `recent` (the peak over the last few seconds
 * too) stays under 60 % of.
 */
export const nextCeiling = (held: number | null, peak: number, recent: number) => {
  const fit = ceilingOf(peak);
  if (held === null || fit >= held) return fit;
  return Math.min(held, stepAbove(recent * DROP_HEADROOM));
};

type Current = { readonly [F in Field]: number | null };

/**
 * What the server is using right now: its run's newest sample, rates against the one before.
 * `undefined` when it is not running or has no sample in that run.
 */
export const currentOf = (
  samples: ReadonlyArray<Sample>,
  runId: string | null,
): { readonly sample: Sample; readonly values: Current } | undefined => {
  const index = samples.findLastIndex((sample) => sample.runId === runId);
  const sample = samples[index];
  if (runId === null || sample === undefined) return undefined;
  const previous = samples[index - 1];
  const rate = (pick: (each: Sample) => number) =>
    previous === undefined ? null : (rates([previous, sample], pick)[1] ?? null);
  return {
    sample,
    values: {
      cpuCores: sample.cpuCores,
      memoryBytes: sample.memoryBytes,
      rx: rate((each) => each.rxBytesTotal),
      tx: rate((each) => each.txBytesTotal),
      read: rate((each) => each.readBytesTotal),
      write: rate((each) => each.writtenBytesTotal),
    },
  };
};

/** Why the usage cards show no live reading, said once for all of them; `null` when they do. */
export type UsageNotice =
  | { readonly kind: "loading" }
  | { readonly kind: "waiting" }
  | { readonly kind: "stale"; readonly at: string }
  | { readonly kind: "empty" };

export const usageNoticeOf = ({
  loaded,
  failed,
  active,
  latest,
  fresh,
  plotted,
}: {
  readonly loaded: boolean;
  /** The error banner explains a failed load; this would only repeat or contradict it. */
  readonly failed: boolean;
  readonly active: boolean;
  /** When this run's newest sample was taken. */
  readonly latest: string | undefined;
  readonly fresh: boolean;
  /** Whether any chart has something to draw. */
  readonly plotted: boolean;
}): UsageNotice | null => {
  if (failed) return null;
  if (!loaded) return { kind: "loading" };
  if (!active) return plotted ? null : { kind: "empty" };
  if (latest === undefined) return { kind: "waiting" };
  return fresh ? null : { kind: "stale", at: latest };
};
