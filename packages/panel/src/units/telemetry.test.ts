import { Bytes } from "@alloco/contract/pure";
import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import {
  formatMemory,
  formatPair,
  formatRate,
  formatUptime,
  liveOf,
  liveRate,
  pulseOf,
  sortedBy,
} from "./telemetry.ts";

type Sample = Schemas["MetricSample"];
type Unit = Pick<Schemas["Unit"], "id" | "name" | "observedState" | "setup" | "limits" | "runtime">;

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
  startedAt: string | null = null,
): Unit => ({
  id,
  name: id,
  observedState,
  setup: null,
  limits: { cpuMillis: 2000, memoryMiB: 2048, pidsLimit: 512 },
  runtime: {
    cause: null,
    runId,
    observedAt: null,
    startedAt,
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
  it("rounds memory to whole MiB without losing smaller readings or fractions of GiB", () => {
    expect(formatPair(formatMemory(1009.8 * Bytes.MiB), formatMemory(3.3 * Bytes.GiB))).toBe(
      "1010 MiB / 3.3 GiB",
    );
    expect(formatMemory(Bytes.GiB - 1)).toBe("1 GiB");
    expect(formatMemory(Bytes.MiB / 2)).toBe("512 KiB");
    expect(formatMemory(0)).toBe("0 B");
  });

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

  it("shows one completed unit of uptime, keeping hours through the second day", () => {
    const now = T0 + 1000;
    const since = (ms: number) => new Date(now - ms).toISOString();
    const hour = 3_600_000;
    expect(formatUptime(since(-5000), now)).toBe("<1m");
    expect(formatUptime(since(30_000), now)).toBe("<1m");
    expect(formatUptime(since(4 * 60_000), now)).toBe("4m");
    expect(formatUptime(since(hour), now)).toBe("1h");
    expect(formatUptime(since(48 * hour - 1), now)).toBe("47h");
    expect(formatUptime(since(48 * hour), now)).toBe("2d");
    expect(formatUptime(since((4 * 24 + 18) * hour), now)).toBe("4d");
    expect(formatUptime("invalid", now)).toBe("–");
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

  it("distinguishes missing readings from measured zero", () => {
    const waiting = pulseOf([unit("a")], new Map());
    expect(waiting.reporting).toBe(0);
    expect(waiting.rate).toBeNull();
    const first = pulseOf([unit("a")], new Map([["a", [sample(0)]]]));
    expect(first.reporting).toBe(1);
    expect(first.rate).toBeNull();
    const idle = pulseOf([unit("a")], new Map([["a", [sample(0), sample(2)]]]));
    expect(idle.rate).toEqual({ rxBytesPerSec: 0, txBytesPerSec: 0 });
  });

  it("only counts limits from servers reporting usage", () => {
    const pulse = pulseOf([unit("a"), unit("b")], new Map([["a", [sample(0), sample(2)]]]));
    expect(pulse.active).toBe(2);
    expect(pulse.reporting).toBe(1);
    expect(pulse.reportingRate).toBe(1);
    expect(pulse.cpu).toEqual({ used: 0.5, held: 2 });
    expect(pulse.memory).toEqual({ used: Bytes.GiB, held: 2 * Bytes.GiB });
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

  it("reads names and addresses A to Z, numbers as numbers", () => {
    const servers = [
      unit("server-10"),
      unit("Server-2"),
      unit("hub"),
      unit("off", "stopped", null),
    ];
    const address = new Map([
      ["server-10", "5.196.91.230:50013"],
      ["Server-2", "5.196.91.230:8000"],
      ["hub", "10.0.0.2:6567"],
    ]);
    const by = (key: "name" | "address") =>
      sortedBy(servers, new Map(), key, (each) => address.get(each.id)).map((each) => each.id);
    expect(by("name")).toEqual(["hub", "off", "Server-2", "server-10"]);
    expect(by("address")).toEqual(["Server-2", "server-10", "hub", "off"]);
  });

  it("puts the longest-running server first, and those not running last", () => {
    const servers = [
      unit("fresh", "running", "run_a", "2026-12-20T10:00:00Z"),
      unit("off", "stopped", null, "2026-12-01T00:00:00Z"),
      unit("veteran", "running", "run_a", "2026-11-20T10:00:00Z"),
    ];
    expect(sortedBy(servers, new Map(), "uptime").map((each) => each.id)).toEqual([
      "veteran",
      "fresh",
      "off",
    ]);
  });
});
