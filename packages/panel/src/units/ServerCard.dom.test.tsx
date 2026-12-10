import { Bytes } from "@alloco/contract/pure";
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { applyEvent } from "../api/events.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { ServerCard } from "./ServerCard.tsx";

type Unit = Schemas["Unit"];

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const NOW = Date.parse("2026-12-10T12:00:00Z");
const UP_MS = ((4 * 24 + 18) * 60 + 5) * 60_000;

const server = (id: string, over: Partial<Unit> = {}): Unit => ({
  id,
  projectId: "prj_01m83gn9e8ef7bz15dxksj99sv",
  name: id,
  kind: "game",
  recipeId: null,
  bridgeIp: "10.42.1.2",
  limits: { cpuMillis: 2000, memoryMiB: 2048, pidsLimit: 512 },
  cpuPins: null,
  wantedState: "running",
  observedState: "running",
  runtime: {
    cause: null,
    haltedReason: null,
    runId: "run_a",
    observedAt: null,
    startedAt: new Date(NOW - UP_MS).toISOString(),
    ready: true,
    readyAt: null,
    readinessProbe: null,
  },
  setup: null,
  config: null,
  startsAfter: [],
  revision: 1,
  createdAt: "2026-11-23T00:00:00Z",
  ...over,
});

const feed = (unit: string, second: number, data: Partial<Schemas["MetricSample"]>) =>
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

const render = async (unit: Unit) => {
  vi.stubGlobal(
    "fetch",
    async (request: Request) =>
      new Response(
        request.method === "POST"
          ? JSON.stringify({
              cursor: "c1",
              decisions: [{ status: "deny", reason: "No.", missing: [], extendUrl: null }],
            })
          : JSON.stringify({ type: "about:blank", title: "Not found", status: 404 }),
        {
          status: request.method === "POST" ? 200 : 404,
          headers: { "content-type": "application/json" },
        },
      ),
  );
  const client = createQueryClient({ retryDelay: 0 });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <ServerCard org={ORG} unit={unit} />
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  await act(() => vi.waitFor(() => expect(client.isFetching()).toBe(0)));
  return host.textContent ?? "";
};

describe("ServerCard", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("shows live CPU, memory, uptime and throughput for a running server", async () => {
    feed("unt_live", 0, {});
    feed("unt_live", 2, { rxBytesTotal: 376 * Bytes.KiB, txBytesTotal: 1280 * Bytes.KiB });
    const text = await render(server("unt_live"));
    expect(text).toContain("up 4d 18h");
    expect(text).toContain("68%");
    expect(text).toContain("60%");
    expect(text).toContain("1.2 / 2 GiB");
    expect(text).toContain("1.4 / 2 cores");
    expect(text).toContain("188 KiB/s");
    expect(text).toContain("640 KiB/s");
  });

  it("shows dashes and the memory cap before the first sample", async () => {
    const text = await render(server("unt_waiting"));
    expect(text).toContain("–");
    expect(text).toContain("2 GiB cap");
    expect(text).not.toContain("%");
    expect(text).not.toContain("B/s");
  });

  it("ignores samples of an earlier run once stopped", async () => {
    feed("unt_stopped", 0, {});
    const text = await render(
      server("unt_stopped", {
        observedState: "stopped",
        runtime: { ...server("x").runtime, runId: null, startedAt: null },
      }),
    );
    expect(text).not.toContain("up ");
    expect(text).not.toContain("68%");
    expect(text).toContain("2 GiB cap");
  });

  it("keeps the restart badge in the footer over throughput", async () => {
    feed("unt_restart", 0, {});
    feed("unt_restart", 2, { rxBytesTotal: 4096 });
    const text = await render(
      server("unt_restart", {
        config: {
          process: null,
          pinnedRecipeRevisionId: null,
          mounts: [],
          pendingRestart: true,
          pendingRestartReasons: ["variables"],
          restartNotes: [],
        },
      }),
    );
    expect(text).toContain("Restart needed");
    expect(text).not.toContain("B/s");
  });
});
