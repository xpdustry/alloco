import { Bytes } from "@alloco/contract/pure";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { applyEvent } from "../api/events.ts";
import { keys } from "../api/keys.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { Fleet } from "../projects/Fleet.tsx";
import { MobileServerList } from "../projects/MobileServerList.tsx";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { primaryAddress, type Address } from "./Addresses.tsx";
import { STALE_MS } from "./freshness.ts";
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
  wantedState: "running",
  observedState: "running",
  runtime: {
    cause: null,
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

const mount = async (content: ReactNode, client = createQueryClient({ retryDelay: 0 })) => {
  vi.stubGlobal("fetch", async (request: Request) => {
    const headers = { "content-type": "application/json" };
    if (request.method !== "POST") {
      return new Response(
        JSON.stringify({ type: "about:blank", title: "Not found", status: 404 }),
        { status: 404, headers },
      );
    }
    const body: { readonly checks: ReadonlyArray<Schemas["Check"]> } = await request.json();
    return new Response(
      JSON.stringify({
        cursor: "c1",
        decisions: body.checks.map(() => ({
          status: "deny",
          reason: "No.",
          missing: [],
          extendUrl: null,
        })),
      }),
      { headers },
    );
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(async () => {
    await act(async () => root.unmount());
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>{content}</TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  await act(() => vi.waitFor(() => expect(client.isFetching()).toBe(0)));
  return host;
};

const render = async (unit: Unit, client = createQueryClient({ retryDelay: 0 })) =>
  (await mount(<ServerCard org={ORG} unit={unit} />, client)).textContent ?? "";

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

  it("does not offer cached network addresses when access is denied", async () => {
    const unit = server("unt_private");
    const client = createQueryClient({ retryDelay: 0 });
    client.setQueryData(keys.domains(unit.id), {
      domains: [
        { kind: "http", hostname: "cached.example.com", acmeState: "active", redirect: null },
      ],
    });
    const text = await render(unit, client);
    expect(text).not.toContain("cached.example.com");
    expect(document.querySelector('[aria-label^="View all addresses"]')).toBeNull();
  });

  it("shows the usable address first when a domain redirects or is still pending", () => {
    const domain: Address = {
      text: "play.example.com",
      kind: "domain",
      port: 8080,
      protocol: "tcp",
      certificate: "active",
      redirects: false,
    };
    const pending: Address = { ...domain, text: "new.example.com", certificate: "pending" };
    const failed: Address = { ...domain, text: "expired.example.com", certificate: "failed" };
    const redirect = { ...domain, text: "old.example.com", redirects: true };
    expect(primaryAddress([failed, pending, redirect, domain])).toBe(domain);
    expect(primaryAddress([pending])).toBe(pending);
  });

  it("emphasises high CPU and memory independently in compact rows until usage drops", async () => {
    const unit = server("unt_pressure");
    feed(unit.id, 0, { cpuCores: 1.5, memoryBytes: 1.9 * Bytes.GiB });
    const host = await mount(<MobileServerList org={ORG} units={[unit]} />);
    const warning = host.querySelector(".text-warning-foreground");
    const critical = host.querySelector(".text-destructive-foreground");
    expect(warning?.textContent).toBe("75%");
    expect(critical?.textContent).toBe("95%");
    expect(warning?.classList.contains("font-bold")).toBe(true);
    expect(critical?.classList.contains("font-bold")).toBe(true);

    await act(async () => feed(unit.id, 2, { cpuCores: 0.4, memoryBytes: Bytes.GiB }));
    expect(host.textContent).toContain("20%");
    expect(host.textContent).toContain("50%");
    expect(
      host.querySelector(".text-warning-foreground, .text-destructive-foreground, .font-bold"),
    ).toBeNull();
  });

  it("keeps a sorted fleet in place as readings change, then expires stalled readings", async () => {
    const first = server("unt_quiet");
    const second = server("unt_busy");
    const sample = (unit: Unit, second: number, cpuCores: number) =>
      feed(unit.id, second, { cpuCores });
    sample(first, 0, 0.2);
    sample(second, 0, 1.8);
    const host = await mount(<Fleet org={ORG} project={first.projectId} units={[first, second]} />);
    const names = () => [...host.querySelectorAll("a")].map((link) => link.textContent);
    const sort = () =>
      act(async () => host.querySelector<HTMLButtonElement>('[aria-label^="CPU,"]')?.click());
    await sort();
    expect(names()).toEqual([second.name, first.name]);
    vi.useFakeTimers();
    await act(async () => {
      sample(first, 2, 1.9);
      sample(second, 2, 0.1);
    });
    expect(names()).toEqual([second.name, first.name]);
    expect(host.textContent).toContain("95%");
    await sort();
    await sort();
    expect(names()).toEqual([first.name, second.name]);
    await act(async () => vi.advanceTimersByTime(STALE_MS));
    expect(host.textContent).not.toContain("%");
    expect(host.textContent).toContain("Awaiting samples");
  });

  it("distinguishes an unexpected stop from an intentional one", async () => {
    const unit = server("unt_disk", { observedState: "stopped" });
    const stopped = { ...unit, runtime: { ...unit.runtime, cause: "Disk limit exceeded" } };
    const text = await render(stopped);
    expect(text).toContain("Unexpected stop");
    expect(text).not.toContain("Disk limit exceeded");
    expect(text).toContain("2 GiB cap");
    const planned = await render({ ...stopped, wantedState: "stopped" });
    expect(planned).toContain("Stopped");
    expect(planned).not.toContain("Disk limit exceeded");
  });

  it("keeps setup and crash details out of both server lists", async () => {
    const failed = server("unt_setup", {
      observedState: "stopped",
      setup: {
        state: "failed",
        error: "Could not pull the image",
        operationId: "op_setup",
        at: new Date(NOW).toISOString(),
      },
    });
    const halted = server("unt_halted", {
      observedState: "halted",
      runtime: { ...failed.runtime, cause: "Exited with code 137" },
    });
    const host = await mount(
      <Fleet org={ORG} project={failed.projectId} units={[failed, halted]} />,
    );
    for (const view of ["Card", "Table"]) {
      const button = host.querySelector<HTMLButtonElement>(`[aria-label="${view} view"]`);
      await act(async () => button?.click());
      expect(button?.getAttribute("aria-pressed")).toBe("true");
      expect(host.textContent).toContain("Setup failed");
      expect(host.textContent).toContain("Halted");
      expect(host.textContent).not.toContain("Could not pull the image");
      expect(host.textContent).not.toContain("Exited with code 137");
    }
  });

  it("shows CPU, memory, uptime and a single combined network rate", async () => {
    feed("unt_live", 0, {});
    feed("unt_live", 2, { rxBytesTotal: 376 * Bytes.KiB, txBytesTotal: 1280 * Bytes.KiB });
    const text = await render(server("unt_live"));
    expect(text).toContain("4d");
    expect(text).toContain("for 4 days 18 h");
    expect(text).toContain("68%");
    expect(text).toContain("60%");
    expect(text).toContain("1.2 / 2 GiB");
    expect(text).toContain("1.4 / 2 cores");
    expect(text).toContain("828 KiB/s");
    expect(text).not.toContain("188 KiB/s");
    expect(text).not.toContain("640 KiB/s");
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
    expect(document.querySelector("time")).toBeNull();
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
