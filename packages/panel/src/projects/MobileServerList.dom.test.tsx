import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { panelHref } from "../navigation/links.ts";
import { paths } from "../navigation/router.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { MobileServerList } from "./MobileServerList.tsx";

type Unit = Schemas["Unit"];

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";

const server = (name: string, over: Partial<Unit> = {}): Unit => ({
  id: `unt_${name}`,
  projectId: "prj_01m83gn9e8ef7bz15dxksj99sv",
  name,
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
    startedAt: "2026-12-10T12:00:00Z",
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

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

const mount = async (
  units: ReadonlyArray<Unit>,
  allow: (check: Schemas["Check"]) => boolean = () => true,
) => {
  const requested: Array<string> = [];
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    requested.push(path);
    if (path === "/v1/checks") {
      const body: { readonly checks: ReadonlyArray<Schemas["Check"]> } = await request.json();
      return json({
        cursor: "c1",
        decisions: body.checks.map((check) => ({
          status: allow(check) ? "allow" : "deny",
          reason: null,
          missing: [],
          extendUrl: null,
        })),
      });
    }
    if (path.endsWith("/ports")) return json({ cursor: "c1", ports: [] });
    if (path.endsWith("/domains")) return json({ cursor: "c1", domains: [] });
    return json({ cursor: "c1", node: { name: "xn4", addresses: ["203.0.113.7"] } });
  });
  const client = createQueryClient({ retryDelay: 0 });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(async () => {
    await act(async () => root.unmount());
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <MobileServerList org={ORG} units={units} />
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  await act(() =>
    vi.waitFor(() => {
      expect(requested).toContain("/v1/checks");
      expect(client.isFetching()).toBe(0);
    }),
  );
  // An address appears a few reads after its details open.
  const press = async (label: string) => {
    const button = await act(() =>
      vi.waitFor(() => {
        const found = host.querySelector<HTMLButtonElement>(`button[aria-label^="${label}"]`);
        if (found === null) throw new Error(`No button "${label}"`);
        return found;
      }),
    );
    await act(async () => button.click());
  };
  return { host, requested, writeText, press };
};

describe("MobileServerList", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("links each row to its server, and to the console only where it may be read", async () => {
    const { host } = await mount(
      [server("survival"), server("creative")],
      (check) => JSON.stringify(check.targets) === JSON.stringify({ unit: "unt_survival" }),
    );
    // The permission query can finish before React commits the allowed shortcut.
    await act(() =>
      vi.waitFor(() => {
        expect(host.querySelector('a[aria-label="Console for survival"]')).not.toBeNull();
      }),
    );
    const links = [...host.querySelectorAll("a")].map((link) => [
      link.getAttribute("aria-label") ?? link.textContent,
      link.getAttribute("href"),
    ]);
    expect(links).toEqual([
      ["survival", panelHref(paths.server(ORG, "unt_survival"))],
      ["Console for survival", panelHref(paths.server(ORG, "unt_survival", "console"))],
      ["creative", panelHref(paths.server(ORG, "unt_creative"))],
    ]);
    expect(host.querySelector("a a, a button, button a, button button")).toBeNull();
  });

  it("uses runtime console availability even when it contradicts the server kind", async () => {
    const { host } = await mount([
      server("game", { runtime: { ...server("game").runtime, console: false } }),
      server("service", { kind: "app", runtime: { ...server("service").runtime, console: true } }),
    ]);
    await act(() =>
      vi.waitFor(() => {
        expect(host.querySelector('a[aria-label="Logs for game"]')).not.toBeNull();
        expect(host.querySelector('a[aria-label="Console for service"]')).not.toBeNull();
      }),
    );
  });

  it("names the shortcut Logs when there is no command input", async () => {
    const { host } = await mount([server("bot", { kind: "app" })]);
    await act(() =>
      vi.waitFor(() => {
        expect(host.querySelector('a[aria-label="Logs for bot"]')?.getAttribute("href")).toBe(
          panelHref(paths.server(ORG, "unt_bot", "console")),
        );
      }),
    );
  });

  it("reads and copies an address only once its details are open", async () => {
    const { host, requested, writeText, press } = await mount([server("survival")]);
    expect(requested.filter((path) => path !== "/v1/checks")).toEqual([]);
    const details = host.querySelector('[aria-label="Details for survival"]');
    expect(details?.getAttribute("aria-expanded")).toBe("false");
    await press("Details for survival");
    expect(details?.getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).toContain("Up for");
    await press("Copy survival, private to project");
    expect(writeText).toHaveBeenCalledWith("survival");
  });

  it("keeps faults and pending restarts in sight, and the cause in the details", async () => {
    const halted = server("backend", { observedState: "halted" });
    const { host, press } = await mount([
      { ...halted, runtime: { ...halted.runtime, cause: "Exited with code 137" } },
      server("survival", {
        config: {
          process: null,
          pinnedRecipeRevisionId: null,
          mounts: [],
          pendingRestart: true,
          pendingRestartReasons: ["variables"],
          restartNotes: [],
        },
      }),
    ]);
    const [fault, restart] = host.querySelectorAll("li");
    expect(fault?.textContent).toContain("Halted");
    expect(fault?.textContent).toContain("Off");
    expect(restart?.textContent).toContain("Restart needed");
    expect(host.textContent).not.toContain("Exited with code 137");
    await press("Details for backend");
    expect(fault?.textContent).toContain("Exited with code 137");
  });
});
