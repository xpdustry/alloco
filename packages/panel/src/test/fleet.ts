import { Bytes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { applyEvent } from "../api/events.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { testUnit } from "./fixtures.ts";

type Unit = Schemas["Unit"];
export const NOW = Date.parse("2026-12-10T12:00:00Z");
const UP_MS = ((4 * 24 + 18) * 60 + 5) * 60_000;

export const server = (id: string, over: Partial<Unit> = {}): Unit =>
  testUnit({
    id,
    projectId: "prj_01m83gn9e8ef7bz15dxksj99sv",
    name: id,
    limits: { cpuMillis: 2000, memoryMiB: 2048, pidsLimit: 512 },
    runtime: {
      runId: "run_a",
      startedAt: new Date(NOW - UP_MS).toISOString(),
      ready: true,
    },
    ...over,
  });

export const feed = (unit: string, second: number, data: Partial<Schemas["MetricSample"]>) =>
  applyEvent(createQueryClient(), "unit.metrics", {
    type: "unit.metrics",
    scope: `unit:${unit}`,
    resourceId: unit,
    data: {
      runId: "run_a",
      sampledAt: new Date(Date.UTC(2026, 11, 10, 12, 0, second)).toISOString(),
      intervalMs: 2000,
      cpuCores: 1.36,
      memoryBytes: 1.2 * Bytes.GiB,
      rxBytesTotal: 0,
      txBytesTotal: 0,
      readBytesTotal: 0,
      writtenBytesTotal: 0,
      ...data,
    },
  });
