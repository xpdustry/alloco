/**
 * Live figures for server cards and the project summary, read from the panel's per-unit
 * history of 2 s SSE samples. Only samples of a unit's current run count.
 */
import { Bytes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { isActive } from "./UnitState.tsx";

type Sample = Schemas["MetricSample"];
type Unit = Pick<Schemas["Unit"], "id" | "observedState" | "limits" | "runtime">;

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

/** `1.2 / 2 GiB` when both sides share a unit, `983 MiB / 2 GiB` otherwise. */
export const formatPair = (used: string, cap: string) => {
  if (used === "0 B") return `0 / ${cap}`;
  const unit = cap.slice(cap.lastIndexOf(" "));
  return used.endsWith(unit) ? `${used.slice(0, -unit.length)} / ${cap}` : `${used} / ${cap}`;
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const formatUptime = (startedAt: string, now: number) => {
  const up = Math.max(0, now - Date.parse(startedAt));
  if (!Number.isFinite(up)) return "–";
  if (up < MINUTE) return "<1m";
  if (up < HOUR) return `${Math.floor(up / MINUTE)}m`;
  if (up < 2 * DAY) return `${Math.floor(up / HOUR)}h`;
  return `${Math.floor(up / DAY)}d`;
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

export type SortKey = "cpu" | "memory" | "network";

const metricOf = (key: SortKey, live: Live): number | null => {
  if (key === "cpu") return live.cpu ?? null;
  if (key === "memory") return live.memory ?? null;
  return live.rate === null ? null : totalRate(live.rate);
};

/** Active servers first, then the busiest by `key`; servers without a reading keep their order last. */
export const sortedBy = <U extends Unit>(
  units: ReadonlyArray<U>,
  histories: ReadonlyMap<string, ReadonlyArray<Sample>>,
  key: SortKey | null,
): ReadonlyArray<U> => {
  if (key === null) return units;
  const ranked = units.map((unit, index) => ({
    unit,
    index,
    on: isActive(unit.observedState),
    metric: metricOf(key, liveOf(unit, histories.get(unit.id))),
  }));
  return ranked
    .toSorted(
      (a, b) =>
        Number(b.on) - Number(a.on) || (b.metric ?? -1) - (a.metric ?? -1) || a.index - b.index,
    )
    .map((each) => each.unit);
};
