/**
 * Live figures for server cards and the project summary, read from the panel's per-unit
 * history of 2 s SSE samples. Only samples of a unit's current run count.
 */
import { Bytes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { formatUptime } from "../ui/Time.tsx";
import { isActive } from "./UnitState.tsx";

export { formatUptime };

type Sample = Schemas["MetricSample"];
type Unit = Pick<Schemas["Unit"], "id" | "name" | "observedState" | "setup" | "limits" | "runtime">;

export interface Rate {
  readonly rxBytesPerSec: number;
  readonly txBytesPerSec: number;
}

/** From the last two samples of one run; `null` before the second sample or when a counter went back. */
export const liveRate = (history: ReadonlyArray<Sample>): Rate | null => {
  const last = history.at(-1);
  const previous = history.at(-2);
  if (last === undefined || previous === undefined || last.runId !== previous.runId) return null;
  const rx = last.rxBytesTotal - previous.rxBytesTotal;
  const tx = last.txBytesTotal - previous.txBytesTotal;
  if (rx < 0 || tx < 0) return null;
  const elapsed = Date.parse(last.sampledAt) - Date.parse(previous.sampledAt);
  const seconds = (elapsed > 0 ? elapsed : last.intervalMs) / 1000;
  return seconds > 0 ? { rxBytesPerSec: rx / seconds, txBytesPerSec: tx / seconds } : null;
};

export const totalRate = (rate: Rate) => rate.rxBytesPerSec + rate.txBytesPerSec;

export const formatRate = (bytesPerSec: number) => `${Bytes.format(bytesPerSec)}/s`;

/** Whole MiB for live memory counters. Round before formatting so 1023.9 MiB becomes 1 GiB. */
export const formatMemory = (bytes: number) =>
  Bytes.format(
    bytes >= Bytes.MiB && bytes < Bytes.GiB ? Math.round(bytes / Bytes.MiB) * Bytes.MiB : bytes,
  );

/** `1.2 / 2 GiB` when both sides share a unit, `983 MiB / 2 GiB` otherwise. */
export const formatPair = (used: string, cap: string) => {
  if (used === "0 B") return `0 / ${cap}`;
  const unit = cap.slice(cap.lastIndexOf(" "));
  return used.endsWith(unit) ? `${used.slice(0, -unit.length)} / ${cap}` : `${used} / ${cap}`;
};

export const cpuCap = (unit: Unit) => unit.limits.cpuMillis / 1000;
export const memoryCap = (unit: Unit) => unit.limits.memoryMiB * Bytes.MiB;

/** The samples of the unit's current run while it is active, otherwise none. */
const currentRun = (unit: Unit, history: ReadonlyArray<Sample> | undefined) =>
  isActive(unit.observedState) && history !== undefined
    ? history.filter((sample) => sample.runId === unit.runtime.runId)
    : [];

export interface Live {
  readonly sample: Sample | undefined;
  readonly cpu: number | undefined;
  readonly memory: number | undefined;
  readonly rate: Rate | null;
}

export const liveOf = (unit: Unit, history: ReadonlyArray<Sample> | undefined): Live => {
  const run = currentRun(unit, history);
  const sample = run.at(-1);
  return {
    sample,
    cpu: sample === undefined ? undefined : sample.cpuCores / cpuCap(unit),
    memory: sample === undefined ? undefined : sample.memoryBytes / memoryCap(unit),
    rate: liveRate(run),
  };
};

interface Share {
  readonly used: number;
  readonly held: number;
}

export interface ProjectPulse {
  readonly cpu: Share;
  readonly memory: Share;
  readonly rate: Rate | null;
  readonly active: number;
  readonly reporting: number;
  readonly reportingRate: number;
}

export const shareOf = (part: Share) => (part.held > 0 ? part.used / part.held : 0);

export const pulseOf = (
  units: ReadonlyArray<Unit>,
  histories: ReadonlyMap<string, ReadonlyArray<Sample>>,
): ProjectPulse => {
  const on = units.filter((unit) => isActive(unit.observedState));
  const readings = on.flatMap((unit) => {
    const run = currentRun(unit, histories.get(unit.id));
    const sample = run.at(-1);
    return sample === undefined ? [] : [{ unit, sample, rate: liveRate(run) }];
  });
  const rates = readings.flatMap(({ rate }) => (rate === null ? [] : [rate]));
  return {
    active: on.length,
    reporting: readings.length,
    reportingRate: rates.length,
    cpu: {
      used: readings.reduce((sum, { sample }) => sum + sample.cpuCores, 0),
      held: readings.reduce((sum, { unit }) => sum + cpuCap(unit), 0),
    },
    memory: {
      used: readings.reduce((sum, { sample }) => sum + sample.memoryBytes, 0),
      held: readings.reduce((sum, { unit }) => sum + memoryCap(unit), 0),
    },
    rate:
      on.length > 0 && rates.length === 0
        ? null
        : {
            rxBytesPerSec: rates.reduce((sum, rate) => sum + rate.rxBytesPerSec, 0),
            txBytesPerSec: rates.reduce((sum, rate) => sum + rate.txBytesPerSec, 0),
          },
  };
};

export type SortKey = "name" | "uptime" | "address" | "cpu" | "memory" | "network";

/** Columns read A to Z; the rest rank the most first. */
export const ascending = (key: SortKey) => key === "name" || key === "address";

const metricOf = (key: "cpu" | "memory" | "network", live: Live): number | null => {
  if (key === "cpu") return live.cpu ?? null;
  if (key === "memory") return live.memory ?? null;
  return live.rate === null ? null : totalRate(live.rate);
};

/** Numeric runs compare as numbers: `server-2` before `server-10`, and an IP octet by octet, then its port. */
const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** When a running server came up, as its status badge counts it; `null` for one that is not running. */
const upSince = (unit: Unit) =>
  unit.setup === null && unit.observedState === "running" && unit.runtime.startedAt !== null
    ? Date.parse(unit.runtime.startedAt)
    : null;

/** Missing values sort last, in the order the servers came. */
const byValue =
  <T>(compare: (a: T, b: T) => number) =>
  (a: T | null, b: T | null) =>
    a === null || b === null ? Number(a === null) - Number(b === null) : compare(a, b);

/**
 * Name and address read A to Z; uptime puts the longest-running first. The metrics put active
 * servers first, then the busiest; servers without a reading keep their order last.
 */
export const sortedBy = <U extends Unit>(
  units: ReadonlyArray<U>,
  histories: ReadonlyMap<string, ReadonlyArray<Sample>>,
  key: SortKey | null,
  addressOf: (unit: U) => string | undefined = () => undefined,
): ReadonlyArray<U> => {
  if (key === null) return units;
  const compare = (a: U, b: U): number => {
    switch (key) {
      case "name":
        return natural.compare(a.name, b.name);
      case "address":
        return byValue(natural.compare)(addressOf(a) ?? null, addressOf(b) ?? null);
      case "uptime":
        return byValue<number>((x, y) => x - y)(upSince(a), upSince(b));
      case "cpu":
      case "memory":
      case "network": {
        const metric = (unit: U) => metricOf(key, liveOf(unit, histories.get(unit.id)));
        const on = (unit: U) => Number(isActive(unit.observedState));
        return on(b) - on(a) || (metric(b) ?? -1) - (metric(a) ?? -1);
      }
    }
  };
  return units
    .map((unit, index) => ({ unit, index }))
    .toSorted((a, b) => compare(a.unit, b.unit) || a.index - b.index)
    .map((each) => each.unit);
};
