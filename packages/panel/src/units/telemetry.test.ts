import { Bytes } from "@alloco/contract/pure";
import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import {
  formatPair,
  formatRate,
  formatUptime,
  liveOf,
  liveRate,
  pulseOf,
  sortedBy,
} from "./telemetry.ts";

type Sample = Schemas["MetricSample"];
type Unit = Pick<Schemas["Unit"], "id" | "observedState" | "limits" | "runtime">;

const T0 = Date.parse("2026-12-10T12:00:00Z");

const sample = (seconds: number, over: Partial<Sample> = {}): Sample => ({
  runId: "run_a",
  sampledAt: new Date(T0 + seconds * 1000).toISOString(),
  intervalMs: 2000,
  cpuCores: 0.5,
  memoryBytes: Bytes.GiB,
  rxBytesTotal: 0,
  txBytesTotal: 0,
  readBytesTotal: 0,
  writtenBytesTotal: 0,
  ...over,
});

const unit = (
  id: string,
  observedState: Unit["observedState"] = "running",
  runId: string | null = "run_a",
): Unit => ({
  id,
  observedState,
  limits: { cpuMillis: 2000, memoryMiB: 2048, pidsLimit: 512 },
  runtime: {
    cause: null,
    haltedReason: null,
    runId,
    observedAt: null,
    startedAt: null,
    ready: false,
    readyAt: null,
    readinessProbe: null,
  },
});

describe("liveRate", () => {
  it("needs two samples of one run", () => {
    expect(liveRate([])).toBeNull();
    expect(liveRate([sample(0)])).toBeNull();
    expect(liveRate([sample(0), sample(2, { runId: "run_b" })])).toBeNull();
  });

  it("divides the counter deltas by the time between samples", () => {
    const rate = liveRate([
      sample(0, { rxBytesTotal: 1000, txBytesTotal: 0 }),
      sample(4, { rxBytesTotal: 9000, txBytesTotal: 2000 }),
    ]);
    expect(rate).toEqual({ rxBytesPerSec: 2000, txBytesPerSec: 500 });
  });

  it("falls back to the sample interval when the timestamps do not move", () => {
    const rate = liveRate([sample(0), sample(0, { rxBytesTotal: 4000, intervalMs: 2000 })]);
    expect(rate?.rxBytesPerSec).toBe(2000);
  });

  it("gives no rate when a counter went back", () => {
    expect(liveRate([sample(0, { txBytesTotal: 500 }), sample(2, { txBytesTotal: 100 })])).toBe(
      null,
    );
  });
});

describe("formatting", () => {
  it("formats rates in binary units per second", () => {
    expect(formatRate(0)).toBe("0 B/s");
    expect(formatRate(512)).toBe("512 B/s");
    expect(formatRate(188 * Bytes.KiB)).toBe("188 KiB/s");
    expect(formatRate(1.8 * Bytes.MiB)).toBe("1.8 MiB/s");
    expect(formatRate(2 * Bytes.GiB)).toBe("2 GiB/s");
  });

  it("shares the unit of a used / cap pair when both match", () => {
    expect(formatPair("1.2 GiB", "2 GiB")).toBe("1.2 / 2 GiB");
    expect(formatPair("983 MiB", "2 GiB")).toBe("983 MiB / 2 GiB");
    expect(formatPair("0 B", "1 GiB")).toBe("0 / 1 GiB");
  });

  it("formats uptime compactly", () => {
    const now = T0 + 1000;
    const since = (ms: number) => new Date(now - ms).toISOString();
    expect(formatUptime(since(30_000), now)).toBe("up <1m");
    expect(formatUptime(since(4 * 60_000), now)).toBe("up 4m");
    expect(formatUptime(since((3 * 60 + 12) * 60_000), now)).toBe("up 3h 12m");
    expect(formatUptime(since((4 * 24 + 18) * 3_600_000 + 59 * 60_000), now)).toBe("up 4d 18h");
    expect(formatUptime(since(-5000), now)).toBe("up <1m");
  });
});

describe("liveOf", () => {
  it("reads only the unit's current run while it is active", () => {
    const history = [sample(0), sample(2, { cpuCores: 1.5 })];
    expect(liveOf(unit("a"), history).cpu).toBe(0.75);
    expect(liveOf(unit("a", "stopped"), history).sample).toBeUndefined();
    expect(liveOf(unit("a", "running", "run_b"), history).cpu).toBeUndefined();
  });
});

describe("pulseOf", () => {
  it("adds up active servers against the limits they hold", () => {
    const histories = new Map([
      [
        "a",
        [
          sample(0, { cpuCores: 1, rxBytesTotal: 0 }),
          sample(2, { cpuCores: 1, rxBytesTotal: 4000, txBytesTotal: 2000 }),
        ],
      ],
      ["b", [sample(2, { cpuCores: 0.5, memoryBytes: 512 * Bytes.MiB })]],
    ]);
    const pulse = pulseOf([unit("a"), unit("b"), unit("c", "stopped", null)], histories);
    expect(pulse.cpu).toEqual({ used: 1.5, held: 4 });
    expect(pulse.memory.used).toBe(1.5 * Bytes.GiB);
    expect(pulse.memory.held).toBe(4 * Bytes.GiB);
    expect(pulse.rate).toEqual({ rxBytesPerSec: 2000, txBytesPerSec: 1000 });
  });

  it("reads zero with nothing running", () => {
    const pulse = pulseOf([unit("a", "stopped", null)], new Map());
    expect(pulse.cpu).toEqual({ used: 0, held: 0 });
    expect(pulse.rate).toEqual({ rxBytesPerSec: 0, txBytesPerSec: 0 });
  });
});

describe("sortedBy", () => {
  const units = [unit("off", "stopped", null), unit("quiet"), unit("busy"), unit("unsampled")];
  const histories = new Map([
    ["quiet", [sample(0, { cpuCores: 0.2, memoryBytes: 2 * Bytes.GiB })]],
    ["busy", [sample(0, { cpuCores: 1.8 }), sample(2, { cpuCores: 1.8, rxBytesTotal: 10_000 })]],
  ]);
  const names = (key: Parameters<typeof sortedBy>[2]) =>
    sortedBy(units, histories, key).map((each) => each.id);

  it("keeps the given order without a key", () => {
    expect(names(null)).toEqual(["off", "quiet", "busy", "unsampled"]);
  });

  it("puts active servers first, busiest first", () => {
    expect(names("cpu")).toEqual(["busy", "quiet", "unsampled", "off"]);
    expect(names("memory")).toEqual(["quiet", "busy", "unsampled", "off"]);
    expect(names("network")).toEqual(["busy", "quiet", "unsampled", "off"]);
  });
});
