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
  if (up < MINUTE) return "up <1m";
  if (up < HOUR) return `up ${Math.floor(up / MINUTE)}m`;
  if (up < DAY) return `up ${Math.floor(up / HOUR)}h ${Math.floor((up % HOUR) / MINUTE)}m`;
  return `up ${Math.floor(up / DAY)}d ${Math.floor((up % DAY) / HOUR)}h`;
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
  readonly rate: Rate;
}

export const shareOf = (part: Share) => (part.held > 0 ? part.used / part.held : 0);

export const pulseOf = (
  units: ReadonlyArray<Unit>,
  histories: ReadonlyMap<string, ReadonlyArray<Sample>>,
): ProjectPulse => {
  const on = units.filter((unit) => isActive(unit.observedState));
  const runs = on.map((unit) => currentRun(unit, histories.get(unit.id)));
  const total = (pick: (sample: Sample) => number) =>
    runs.reduce((sum, run) => {
      const last = run.at(-1);
      return sum + (last === undefined ? 0 : pick(last));
    }, 0);
  const live = runs.map(liveRate);
  return {
    cpu: {
      used: total((sample) => sample.cpuCores),
      held: on.reduce((sum, unit) => sum + cpuCap(unit), 0),
    },
    memory: {
      used: total((sample) => sample.memoryBytes),
      held: on.reduce((sum, unit) => sum + memoryCap(unit), 0),
    },
    rate: {
      rxBytesPerSec: live.reduce((sum, rate) => sum + (rate?.rxBytesPerSec ?? 0), 0),
      txBytesPerSec: live.reduce((sum, rate) => sum + (rate?.txBytesPerSec ?? 0), 0),
    },
  };
};

export type SortKey = "cpu" | "memory" | "network";

const metricOf = (key: SortKey, live: Live): number | null => {
  if (key === "cpu") return live.cpu ?? null;
  if (key === "memory") return live.memory ?? null;
  return live.rate === null ? null : live.rate.rxBytesPerSec + live.rate.txBytesPerSec;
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
