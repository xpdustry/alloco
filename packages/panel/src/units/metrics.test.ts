import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import { hasData, rates, readingsOf, statsOf, windowOf } from "./metrics.ts";

const NOW = Date.parse("2026-11-23T12:00:00.000Z");
const MIN = 60_000;

const sample = (at: number, rx: number, runId = "run_1"): Schemas["MetricSample"] => ({
  runId,
  sampledAt: new Date(NOW + at * 1000).toISOString(),
  intervalMs: 2000,
  cpuCores: 0,
  memoryBytes: 0,
  rxBytesTotal: rx,
  txBytesTotal: 0,
  readBytesTotal: 0,
  writtenBytesTotal: 0,
});

describe("the live hour", () => {
  it("reads counters as rates, with a gap where a new run restarts them", () => {
    const samples = [
      sample(0, 0),
      sample(2, 2048),
      sample(4, 2048),
      sample(6, 10, "run_2"),
      sample(8, 4106, "run_2"),
    ];
    expect(rates(samples, (each) => each.rxBytesTotal)).toEqual([null, 1024, 0, null, 2048]);
  });

  it("reads CPU, memory and disk against their limits, and says when there is nothing yet", () => {
    const unit = { limits: { cpuMillis: 2000, memoryMiB: 1024, pidsLimit: 1 } } as const;
    const last = { ...sample(0, 0), cpuCores: 1, memoryBytes: 512 * 1024 * 1024 };
    expect(
      statsOf(unit, last, { volumes: 1, used: 1024, cap: 4096 }).map((stat) => [
        stat.value,
        stat.of,
        stat.part,
      ]),
    ).toEqual([
      ["50%", "of 2 cores", 0.5],
      ["512 MiB", "of 1 GiB", 0.5],
      ["1 KiB", "of 4 KiB", 0.25],
    ]);
    expect(
      statsOf(unit, undefined, { volumes: 0, used: 0, cap: 0 }).map((stat) => stat.value),
    ).toEqual(["–", "–", "–"]);
    expect(statsOf(unit, undefined, null).map((stat) => stat.label)).toEqual(["CPU", "Memory"]);
  });
});

/** 2 s samples from `from` to `to` seconds around NOW, at half a core, rx growing 1 KiB/s. */
const live = (from: number, to: number, runId = "run_1") =>
  Array.from({ length: (to - from) / 2 + 1 }, (_, index) => {
    const at = from + index * 2;
    return { ...sample(at, (at - from) * 1024, runId), cpuCores: 0.5, memoryBytes: 100 };
  });

const rollup = (minutesAgo: number, cpuCores = 0.25): Schemas["MetricRollup"] => ({
  bucket: new Date(NOW - minutesAgo * MIN).toISOString(),
  cpuNanos: cpuCores * 60_000_000_000,
  memoryBytesMax: 2048,
  rxBytes: 60 * 512,
  txBytes: 60 * 10,
  readBytes: 60 * 4,
  writtenBytes: 60 * 8,
});

const nulls = (values: ReadonlyArray<number | null>) =>
  values.flatMap((value, index) => (value === null ? [index] : []));

describe("a range of metrics", () => {
  it("draws the last minute from 2 s samples, one point a second and no gaps between them", () => {
    const window = windowOf(readingsOf({ samples: live(-60, 0), rollups: [] }), "1m", NOW);
    expect(window.cpuCores).toHaveLength(60);
    expect(nulls(window.cpuCores)).toEqual([]);
    expect(window.cpuCores.every((value) => value === 0.5)).toBe(true);
    expect(window.memoryBytes.at(-1)).toBe(100);
    expect(nulls(window.rx)).toEqual([]);
    expect(window.rx.at(-1)).toBe(1024);
    // The first sample of a run has no rate: there is nothing before it.
    const late = windowOf(readingsOf({ samples: live(-30, 0), rollups: [] }), "1m", NOW);
    expect(nulls(late.rx)).toEqual(Array.from({ length: 30 }, (_, index) => index));
  });

  it("leaves a gap where the server was stopped, rather than a line across it", () => {
    const samples = [...live(-60, -40), ...live(-20, 0, "run_2")];
    const window = windowOf(readingsOf({ samples, rollups: [] }), "1m", NOW);
    expect(nulls(window.cpuCores)).toEqual(Array.from({ length: 18 }, (_, index) => 20 + index));
    expect(window.cpuCores[19]).toBe(0.5);
    expect(window.cpuCores[38]).toBe(0.5);
  });

  it("fills the hour with rollups from before the live samples, never counting a minute twice", () => {
    const rollups = [rollup(50), rollup(3), rollup(2), rollup(1)];
    const readings = readingsOf({ samples: live(-120, 0), rollups });
    // The minutes the samples cover stay theirs; the one they start in counts up to them.
    expect(readings.filter((reading) => reading.end - reading.start === MIN)).toHaveLength(1);
    expect(readings.filter((reading) => reading.end - reading.start === MIN - 2000)).toHaveLength(
      1,
    );
    const window = windowOf(readings, "1h", NOW);
    expect(window.cpuCores).toHaveLength(120);
    // 30 s buckets: 50 minutes ago is bucket 20 and 21, the minute 3 ago is 114 and 115.
    expect(window.cpuCores[20]).toBe(0.25);
    expect(window.cpuCores[21]).toBe(0.25);
    expect(window.cpuCores[19]).toBeNull();
    expect(window.cpuCores[114]).toBe(0.25);
    expect(window.cpuCores[117]).toBe(0.5);
  });

  it("keeps the part of a minute before the oldest sample, so no recorded time drops out", () => {
    // The oldest sample covers 12:00:48 to 12:00:50, inside the 12:00 rollup.
    const at = (seconds: number) => ({ ...sample(seconds, 0), cpuCores: 0.5 });
    const readings = readingsOf({ samples: [at(50), at(52)], rollups: [rollup(0)] });
    expect(readings.map((reading) => [reading.start - NOW, reading.end - NOW])).toEqual([
      [0, 48_000],
      [48_000, 50_000],
      [50_000, 52_000],
    ]);
    const window = windowOf(readings, "1m", NOW + MIN);
    expect(nulls(window.cpuCores)).toEqual(Array.from({ length: 8 }, (_, index) => 52 + index));
    expect(window.cpuCores[0]).toBe(0.25);
    expect(window.cpuCores[49]).toBe(0.5);
  });

  it("reads rollups as cores and bytes per second over the day", () => {
    const rollups = Array.from({ length: 10 }, (_, index) => rollup(20 - index));
    const window = windowOf(readingsOf({ samples: [], rollups }), "24h", NOW);
    expect(window.cpuCores).toHaveLength(144);
    // 10 min buckets: minutes 20 to 11 ago fill bucket 142.
    expect(window.cpuCores[142]).toBe(0.25);
    expect(window.memoryBytes[142]).toBe(2048);
    expect(window.rx[142]).toBe(512);
    expect(window.tx[142]).toBe(10);
    expect(window.read[142]).toBe(4);
    expect(window.write[142]).toBe(8);
    expect(window.cpuCores[143]).toBeNull();
    expect(nulls(window.cpuCores)).toHaveLength(143);
  });

  it("folds the minute still in progress into the day, weighted by the time each reading covers", () => {
    const rollups = Array.from({ length: 8 }, (_, index) => rollup(9 - index, 0.25));
    const window = windowOf(readingsOf({ samples: live(-60, 0), rollups }), "24h", NOW);
    // 8 minutes at 0.25 and one at 0.5, from the samples; the first sample starts 2 s early, so
    // the last rollup counts 2 s less.
    const expected = ((8 * MIN - 2000) * 0.25 + 62_000 * 0.5) / (9 * MIN);
    expect(window.cpuCores[143]).toBeCloseTo(expected, 6);
    expect(window.memoryBytes[143]).toBe(2048);
  });

  it("places a week of rollups by the hour, and nothing at all reads as no data", () => {
    const window = windowOf(readingsOf({ samples: [], rollups: [rollup(3 * 24 * 60)] }), "7d", NOW);
    expect(window.cpuCores).toHaveLength(168);
    expect(nulls(window.cpuCores)).toHaveLength(167);
    expect(window.cpuCores[168 - 72]).toBe(0.25);
    expect(hasData(window)).toBe(true);
    expect(hasData(windowOf([], "7d", NOW))).toBe(false);
  });
});
