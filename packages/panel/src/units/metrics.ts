/**
 * Aggregates 2 s live samples and 1 min rollups into time-weighted buckets. Empty buckets stay null
 * (gaps, never zero), and cumulative network/disk rates reset across run boundaries.
 */
import { Bytes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { cores } from "../ui/Usage.tsx";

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

const sampleReadings = (samples: ReadonlyArray<Sample>): ReadonlyArray<Reading> => {
  const rx = rates(samples, (each) => each.rxBytesTotal);
  const tx = rates(samples, (each) => each.txBytesTotal);
  const read = rates(samples, (each) => each.readBytesTotal);
  const write = rates(samples, (each) => each.writtenBytesTotal);
  return samples.map((sample, index) => {
    const end = Date.parse(sample.sampledAt);
    return {
      start: end - sample.intervalMs,
      end,
      values: {
        cpuCores: sample.cpuCores,
        memoryBytes: sample.memoryBytes,
        rx: rx[index] ?? null,
        tx: tx[index] ?? null,
        read: read[index] ?? null,
        write: write[index] ?? null,
      },
    };
  });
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

/** Uses 2 s samples where available and clips the overlapping 1 min rollup at the oldest sample boundary to avoid double-counting. */
export const readingsOf = (metrics: {
  readonly samples: ReadonlyArray<Sample>;
  readonly rollups: ReadonlyArray<Rollup>;
}): ReadonlyArray<Reading> => {
  const live = sampleReadings(metrics.samples);
  const since = live[0]?.start ?? Number.POSITIVE_INFINITY;
  const before = metrics.rollups
    .map(rollupReading)
    .filter((reading) => reading.start < since)
    .map((reading) => (reading.end > since ? { ...reading, end: since } : reading));
  return [...before, ...live];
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

export const hasData = (window: MetricWindow) =>
  FIELDS.some((field) => window[field].some((value) => value !== null));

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
      value: last === undefined ? "–" : Bytes.format(last.memoryBytes),
      of: `of ${Bytes.format(memory)}`,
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
