import { QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { keys } from "../api/keys.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { panelHref } from "../navigation/links.ts";
import { paths, type ServerTab } from "../navigation/router.ts";
import { ServerJump } from "../navigation/ServerJump.tsx";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { ServerPage } from "./ServerPage.tsx";

type Unit = Schemas["Unit"];

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const PROJECT = "prj_01m83gn9e8ef7bz15dxksj99sv";
const UNIT = "unt_01m83gn9e8ef7bz15dxksj99sv";
const NOW = Date.parse("2026-12-10T12:00:00Z");

const makeUnit = (over: Partial<Unit> = {}): Unit => ({
  id: UNIT,
  projectId: PROJECT,
  name: "survival",
  kind: "game",
  recipeId: null,
  bridgeIp: "10.42.1.2",
  limits: { cpuMillis: 2000, memoryMiB: 2048, pidsLimit: 512 },
  wantedState: "running",
  observedState: "running",
  runtime: {
    cause: null,
    runId: "run_1",
    observedAt: null,
    startedAt: "2026-12-10T06:00:00Z",
    ready: true,
    readyAt: null,
    readinessProbe: null,
  },
  setup: null,
  config: {
    mounts: [],
    process: null,
    pinnedRecipeRevisionId: null,
    pendingRestart: false,
    pendingRestartReasons: [],
    restartNotes: [],
  },
  startsAfter: [],
  revision: 1,
  createdAt: "2026-11-23T00:00:00Z",
  ...over,
});

const stubMatchMedia = (mobile: boolean) => {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: query.includes("max-width: 767px") ? mobile : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
};

class SilentSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly readyState = SilentSocket.OPEN;
  addEventListener = vi.fn();
  removeEventListener = vi.fn();
  send = vi.fn();
  close = vi.fn();
}

const mountServer = async ({
  unit = makeUnit(),
  tab = "overview",
  mobile = true,
  allow = () => true,
}: {
  readonly unit?: Unit;
  readonly tab?: ServerTab;
  readonly mobile?: boolean;
  readonly allow?: (action: string) => boolean;
} = {}) => {
  stubMatchMedia(mobile);
  vi.stubGlobal("WebSocket", SilentSocket);
  const powerCalls: Array<string> = [];
  vi.stubGlobal("fetch", async (input: Request | string, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.url;
    const method = typeof input === "string" ? (init?.method ?? "GET") : input.method;
    const headers = { "content-type": "application/json" };
    if (url.includes("/v1/checks") && method === "POST") {
      const body: { readonly checks: ReadonlyArray<Schemas["Check"]> } =
        typeof input === "string"
          ? JSON.parse(typeof init?.body === "string" ? init.body : "{}")
          : await input.json();
      return new Response(
        JSON.stringify({
          cursor: "c1",
          decisions: body.checks.map((check) =>
            allow(check.action)
              ? { status: "allow", reason: null, missing: [], extendUrl: null }
              : { status: "deny", reason: `No ${check.action}`, missing: [], extendUrl: null },
          ),
        }),
        { headers },
      );
    }
    if (
      method === "POST" &&
      /\/v1\/units\/[^/]+\/actions\/(start|stop|restart|cancel-wait)$/u.test(url)
    ) {
      powerCalls.push(url);
      return new Response(JSON.stringify({ unit }), { headers });
    }
    if (url.endsWith(`/v1/units/${unit.id}`)) {
      return new Response(JSON.stringify({ unit }), { headers });
    }
    if (url.includes(`/v1/projects/${PROJECT}/backups`)) {
      return new Response(JSON.stringify({ backups: [] }), { headers });
    }
    if (url.includes(`/v1/units/${unit.id}/metrics`)) {
      return new Response(JSON.stringify({ metrics: { samples: [], rollups: [] } }), { headers });
    }
    if (url.includes("/v1/history")) {
      return new Response(JSON.stringify({ entries: [], nextCursor: null }), { headers });
    }
    if (url.includes(`/v1/units/${unit.id}/runs`)) {
      return new Response(JSON.stringify({ runs: [], nextCursor: null }), { headers });
    }
    if (url.includes(`/v1/units/${unit.id}/ports`)) {
      return new Response(JSON.stringify({ ports: [] }), { headers });
    }
    if (url.includes(`/v1/units/${unit.id}/domains`)) {
      return new Response(JSON.stringify({ domains: [] }), { headers });
    }
    if (url.endsWith("/v1/node")) {
      return new Response(
        JSON.stringify({ node: { id: "nod_1", name: "node", addresses: ["203.0.113.7"] } }),
        { headers },
      );
    }
    return new Response(JSON.stringify({}), { headers });
  });

  const client = createQueryClient({ retryDelay: 0 });
  client.setQueryData(keys.unit(unit.id), { unit });
  client.setQueryData(keys.unitRuns(unit.id), {
    pages: [
      {
        cursor: "c1",
        nextBefore: null,
        runs: [
          {
            id: "run_old",
            startedAt: "2026-12-01T09:00:00Z",
            exitedAt: "2026-12-01T10:00:00Z",
            hasLogs: true,
            cause: "planned_stop",
            exitCode: 0,
          },
        ],
      } satisfies Schemas["UnitRunList"],
    ],
    pageParams: [null],
  });
  client.setQueryData(keys.project(PROJECT), {
    project: {
      id: PROJECT,
      organisationId: ORG,
      name: "mindustry",
      revision: 1,
      createdAt: "2026-11-23T00:00:00Z",
    },
  });

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(async () => {
    await act(async () => root.unmount());
  });
  const route = { page: "server" as const, org: ORG, unit: unit.id, tab };
  const tree: ReactNode = (
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <ServerJump org={ORG} route={route} path={paths.server(ORG, unit.id, tab)}>
          <ServerPage org={ORG} unit={unit.id} tab={tab} />
        </ServerJump>
      </TooltipProvider>
    </QueryClientProvider>
  );
  await act(async () => root.render(tree));
  await act(() => vi.waitFor(() => expect(client.isFetching()).toBe(0)));
  return { host, powerCalls };
};

describe("ServerPage mobile Switchboard", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("renders compact mobile header, top tabs, flat overview, and bottom dock", async () => {
    const { host } = await mountServer({ mobile: true, tab: "overview" });
    const back = host.querySelector<HTMLAnchorElement>('a[aria-label="Back to fleet"]');
    expect(back?.getAttribute("href")).toBe(panelHref(paths.home(ORG)));
    expect(host.querySelector('button[aria-label="Switch server, survival"]')).not.toBeNull();
    expect(host.textContent).toContain("mindustry");
    expect(host.textContent).toContain("Running");

    const nav = host.querySelector('nav[aria-label="Server sections"]');
    expect(nav?.textContent).toBe("OverviewConsoleFilesMore");

    const dock = host.querySelector('[role="region"][aria-label="Server actions"]');
    expect(dock).not.toBeNull();
    expect(dock?.textContent).toContain("Switch");
    expect(dock?.querySelector('button[aria-label="Console"]')).not.toBeNull();
    expect(dock?.querySelector('button[aria-label="Power actions"]')).not.toBeNull();

    const quick = host.querySelector('nav[aria-label="Quick sections"]');
    expect(quick?.textContent).toContain("Backups");
    expect(quick?.textContent).toContain("Activity");
    expect(quick?.textContent).toContain("Settings");
  });

  it("opens live output even when logs from an earlier run are cached", async () => {
    const { host } = await mountServer();
    const link = host.querySelector('section[aria-label="Console"] a');
    expect(link?.getAttribute("href")).toBe(panelHref(paths.server(ORG, UNIT, "console")));
  });

  it("omits bottom dock in Console tab and provides a full-bleed flex min-h-0 flex-1 parent", async () => {
    const { host } = await mountServer({ mobile: true, tab: "console" });
    expect(host.querySelector('[role="region"][aria-label="Server actions"]')).toBeNull();
    const header = host.querySelector("header");
    const consoleParent = header?.nextElementSibling;
    expect(consoleParent?.className).toContain("flex");
    expect(consoleParent?.className).toContain("min-h-0");
    expect(consoleParent?.className).not.toMatch(/\b(p-|px-|py-|gap-|-m)/u);
  });

  it("keeps Switch and Power below read-only logs without duplicating them in the header", async () => {
    const { host } = await mountServer({
      unit: makeUnit({ kind: "app" }),
      mobile: true,
      tab: "console",
    });
    const dock = host.querySelector('[role="region"][aria-label="Server actions"]');
    expect(dock?.textContent).toContain("Switch");
    expect(dock?.querySelector('button[aria-label="Power actions"]')).not.toBeNull();
    expect(dock?.querySelector('button[aria-label="Logs"]')).toBeNull();
    expect(host.querySelector('header button[aria-label^="Power actions"]')).toBeNull();
  });

  it("requires explicit confirmation before running destructive Stop or Restart in Power sheet", async () => {
    const { host, powerCalls } = await mountServer({ mobile: true, tab: "overview" });
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Power actions"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger?.click();
    });

    const stopRow = [...document.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Stop"),
    );
    expect(stopRow).not.toBeUndefined();
    await act(async () => {
      stopRow?.click();
    });
    expect(powerCalls).toEqual([]);
    expect(document.body.textContent).toContain("Stop survival?");

    const confirm = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Stop server",
    );
    expect(confirm).not.toBeUndefined();
    await act(async () => {
      confirm?.click();
    });
    await act(() => vi.waitFor(() => expect(powerCalls.length).toBe(1)));
    expect(powerCalls[0]).toContain("/stop");
  });

  it("opens real More pane with only permitted sections and respects denied permissions", async () => {
    const { host } = await mountServer({
      mobile: true,
      tab: "overview",
      allow: (action) => action !== "console.read" && action !== "backup.list",
    });
    const nav = host.querySelector('nav[aria-label="Server sections"]');
    expect(nav?.textContent).not.toContain("Console");
    expect(host.querySelector('button[aria-label="Console"]')).toBeNull();
    expect(host.querySelector('nav[aria-label="Quick sections"]')?.textContent).not.toContain(
      "Backups",
    );

    const moreButton = [...(nav?.querySelectorAll("button") ?? [])].find(
      (btn) => btn.textContent === "More",
    );
    expect(moreButton).not.toBeUndefined();
    await act(async () => {
      moreButton?.click();
    });
    const moreList = host.querySelector('ul[aria-label="More server sections"]');
    expect(moreList).not.toBeNull();
    expect(moreList?.textContent).not.toContain("Backups");
    expect(moreList?.textContent).toContain("Settings");
    expect(moreList?.textContent).toContain("Activity");
    expect(host.textContent).toContain("Rename server");
  });

  it("preserves desktop layout when viewport is not mobile", async () => {
    const { host } = await mountServer({ mobile: false, tab: "overview" });
    expect(host.querySelector('a[aria-label="Back to fleet"]')).toBeNull();
    expect(host.querySelector('[role="region"][aria-label="Server actions"]')).toBeNull();
    expect(host.querySelector('[role="group"][aria-label="Server actions"]')).not.toBeNull();
  });
});
