import { Bytes, type Catalog } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import type { Rate, Readings, Sample } from "../api/LiveReadings.ts";
import { isActive, isRunning } from "./unitView.ts";

type Unit = Catalog.Unit;
type ReadingUnit = Catalog.Unit | Catalog.FleetUnit;

export const totalRate = (rate: Rate) => rate.rxBytesPerSec + rate.txBytesPerSec;

export const formatRate = (bytesPerSec: number) => `${Bytes.format(bytesPerSec)}/s`;

/** Rounds before formatting, so 1023.9 MiB reads as 1 GiB. */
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

export const cpuCap = (unit: ReadingUnit) => unit.limits.cpuMillis / 1000;
export const memoryCap = (unit: ReadingUnit) => unit.limits.memoryMiB * Bytes.MiB;

export interface Live {
  readonly sample: Sample | undefined;
  readonly cpu: number | undefined;
  readonly memory: number | undefined;
  readonly rate: Rate | null;
}

export const liveOf = (unit: ReadingUnit, readings: Readings): Live => {
  const read = readings.get(unit.id);
  const sample =
    isActive(unit) && read !== undefined && read.runId === unit.runtime.runId ? read : undefined;
  return {
    sample,
    cpu: sample === undefined ? undefined : sample.cpuCores / cpuCap(unit),
    memory: sample === undefined ? undefined : sample.memoryBytes / memoryCap(unit),
    rate: sample?.rate ?? null,
  };
};

interface Share {
  readonly used: number;
  readonly held: number;
}

export interface Pulse {
  readonly cpu: Share;
  readonly memory: Share;
  readonly rate: Rate | null;
  readonly active: number;
  readonly reporting: number;
  readonly reportingRate: number;
}

export const shareOf = ({ used, held }: Share) => (held > 0 ? used / held : 0);

const sum = (values: ReadonlyArray<number>) => values.reduce((total, value) => total + value, 0);

export const pulseOf = (units: ReadonlyArray<ReadingUnit>, readings: Readings): Pulse => {
  const on = units.filter(isActive);
  const read = on.flatMap((unit) => {
    const { sample, rate } = liveOf(unit, readings);
    return sample === undefined ? [] : [{ unit, sample, rate }];
  });
  const rates = read.flatMap(({ rate }) => (rate === null ? [] : [rate]));
  return {
    active: on.length,
    reporting: read.length,
    reportingRate: rates.length,
    cpu: {
      used: sum(read.map(({ sample }) => sample.cpuCores)),
      held: sum(read.map(({ unit }) => cpuCap(unit))),
    },
    memory: {
      used: sum(read.map(({ sample }) => sample.memoryBytes)),
      held: sum(read.map(({ unit }) => memoryCap(unit))),
    },
    rate:
      on.length > 0 && rates.length === 0
        ? null
        : {
            rxBytesPerSec: sum(rates.map(({ rxBytesPerSec }) => rxBytesPerSec)),
            txBytesPerSec: sum(rates.map(({ txBytesPerSec }) => txBytesPerSec)),
          },
  };
};

export const SortKey = Schema.Literals(["name", "uptime", "address", "cpu", "memory", "network"]);
export type SortKey = typeof SortKey.Type;

/** Names and addresses read A to Z. The other columns put the most first. */
export const ascending = (key: SortKey) => key === "name" || key === "address";

/** `server-2` comes before `server-10`, and an IP address compares octet by octet. */
const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

const upSince = (unit: Unit) =>
  isRunning(unit) && unit.runtime.startedAt !== null
    ? DateTime.toEpochMillis(unit.runtime.startedAt)
    : null;

/** Missing values sort last, in the order the servers came. */
const byValue =
  <T>(compare: (a: T, b: T) => number) =>
  (a: T | null, b: T | null) =>
    a === null || b === null ? Number(a === null) - Number(b === null) : compare(a, b);

const metricOf = (key: "cpu" | "memory" | "network", live: Live) => {
  if (key === "network") return live.rate === null ? -1 : totalRate(live.rate);
  return live[key] ?? -1;
};

export const sortedBy = (
  units: ReadonlyArray<Unit>,
  readings: Readings,
  key: SortKey,
  addressOf: (unit: Unit) => string | undefined = () => undefined,
): ReadonlyArray<Unit> => {
  const compare = (a: Unit, b: Unit): number => {
    if (key === "name") return natural.compare(a.name, b.name);
    if (key === "address")
      return byValue(natural.compare)(addressOf(a) ?? null, addressOf(b) ?? null);
    if (key === "uptime") return byValue((x: number, y: number) => x - y)(upSince(a), upSince(b));
    const metric = (unit: Unit) => metricOf(key, liveOf(unit, readings));
    return Number(isActive(b)) - Number(isActive(a)) || metric(b) - metric(a);
  };
  return units.toSorted(compare);
};
