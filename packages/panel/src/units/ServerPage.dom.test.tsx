import { notifyManager, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, assert, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { keys } from "../api/keys.ts";
import { historyQuery } from "../api/operations.ts";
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
  currentRun = false,
  entries = [],
  ports = [],
  domains = [],
}: {
  readonly unit?: Unit;
  readonly tab?: ServerTab;
  readonly mobile?: boolean;
  readonly allow?: (action: string) => boolean;
  readonly currentRun?: boolean;
  readonly entries?: ReadonlyArray<Schemas["HistoryEntry"]>;
  readonly ports?: ReadonlyArray<Schemas["UnitPort"]>;
  readonly domains?: ReadonlyArray<Schemas["Domain"]>;
} = {}) => {
  const history = { entries: [...entries], nextBefore: null, cursor: "c1" };
  const metrics = { metrics: { samples: [], rollups: [] } };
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
      return new Response(JSON.stringify(metrics), { headers });
    }
    if (url.includes("/v1/history")) {
      return new Response(JSON.stringify(history), { headers });
    }
    if (url.includes(`/v1/units/${unit.id}/runs`)) {
      return new Response(JSON.stringify({ runs: [], nextCursor: null }), { headers });
    }
    if (url.includes(`/v1/units/${unit.id}/ports`)) {
      return new Response(JSON.stringify({ ports }), { headers });
    }
    if (url.includes(`/v1/units/${unit.id}/domains`)) {
      return new Response(JSON.stringify({ domains }), { headers });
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
  client.setQueryData(historyQuery(`unit:${unit.id}`).queryKey, {
    pages: [history],
    pageParams: [""],
  });
  client.setQueryData(keys.metrics(unit.id), metrics);
  client.setQueryData(keys.unitRuns(unit.id), {
    pages: [
      {
        cursor: "c1",
        nextBefore: null,
        runs: [
          ...(currentRun
            ? [
                {
                  id: "run_1",
                  startedAt: "2026-12-10T06:00:00Z",
                  exitedAt: null,
                  cause: null,
                  exitCode: null,
                  hasLogs: false,
                },
              ]
            : []),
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
    host.remove();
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
  await act(async () => {
    await vi.waitFor(() => expect(client.isFetching()).toBe(0));
    // The last permission response can be cached before its observers update the tabs.
    await new Promise<void>((resolve) => notifyManager.schedule(resolve));
  });
  return { host, powerCalls };
};

const until = async <T,>(seen: () => T): Promise<T | undefined> => {
  let result: T | undefined;
  await act(async () => {
    result = await vi.waitFor(seen);
  });
  return result;
};

const makeDomain = (
  hostname: string,
  over: Partial<Schemas["HttpDomain"]> = {},
): Schemas["HttpDomain"] => ({
  id: `dom_${hostname}`,
  unitId: UNIT,
  portId: "prt_1",
  kind: "http",
  hostname,
  acmeState: "active",
  dnsIntegrationId: null,
  originLock: false,
  provisionDns: false,
  proxied: false,
  dns: null,
  routeRevision: 1,
  redirect: null,
  routes: [],
  verification: {
    name: `_alloco-verify.${hostname}`,
    value: "tok",
    verifiedAt: "2026-11-23T00:00:00Z",
    method: "txt",
    zone: null,
    by: null,
    zoneRecord: null,
  },
  certificate: {
    state: "active",
    reason: null,
    notAfter: null,
    issuer: null,
    checkedAt: null,
  },
  dnsWarning: null,
  lastCheck: null,
  createdAt: "2026-11-23T00:00:00Z",
  updatedAt: "2026-11-23T00:00:00Z",
  ...over,
});

describe("ServerPage mobile Switchboard", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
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

  it.each([true, false])(
    "shows a single status while waiting for metrics (mobile %s)",
    async (mobile) => {
      const { host } = await mountServer({ mobile });
      const usage = host.querySelector('section[aria-label="Usage"]');
      expect(usage?.querySelectorAll('[role="status"]')).toHaveLength(1);
      expect(usage?.textContent).toContain("Waiting for live readings");
      expect(usage?.querySelector("button")).toBeNull();
    },
  );

  it.each([true, false])(
    "links to saved output on a stopped server (mobile %s)",
    async (mobile) => {
      const { host } = await mountServer({
        mobile,
        unit: makeUnit({ observedState: "stopped", wantedState: "stopped" }),
      });
      const link = host.querySelector('a[href*="?run="]');
      expect(link?.getAttribute("href")).toBe(
        panelHref(paths.server(ORG, UNIT, "console")) + "?run=run_old",
      );
      expect(link?.textContent).toContain("Open saved logs");
      expect(host.querySelector('[role="log"]')).toBeNull();
    },
  );

  it("does not offer an older run while the current exit is still pending", async () => {
    const { host } = await mountServer({
      currentRun: true,
      unit: makeUnit({ observedState: "stopped", wantedState: "stopped" }),
    });
    expect(host.querySelector('a[href*="?run="]')).toBeNull();
  });

  it.each(["power.read", "console.read"])("hides cached saved logs without %s", async (denied) => {
    const { host } = await mountServer({
      allow: (action) => action !== denied,
      unit: makeUnit({ observedState: "halted" }),
    });
    expect(host.querySelector('a[href*="?run="]')).toBeNull();
  });

  it("keeps event text in Activity and shows only the latest time in its shortcut", async () => {
    const { host } = await mountServer({
      entries: [
        {
          id: "start",
          at: "2026-12-10T10:00:00Z",
          organisationId: ORG,
          projectId: PROJECT,
          unitId: UNIT,
          actor: "person:alice",
          actorName: { name: "alice", ownerName: null },
          verb: "unit.start",
          detail: {},
          operationId: null,
        },
      ],
    });
    const quick = host.querySelector('nav[aria-label="Quick sections"]');
    const activity = quick?.querySelector(
      `a[href="${panelHref(paths.server(ORG, UNIT, "history"))}"]`,
    );
    expect(activity?.querySelector("time")?.dateTime).toBe("2026-12-10T10:00:00Z");
    expect(activity?.textContent).toBe(`Activity${activity?.querySelector("time")?.textContent}`);
    expect(host.querySelector('[aria-label="Changes to apply"]')).toBeNull();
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

  it.each([true, false])(
    "reviews saved changes without restarting or needing power rights (mobile=%s)",
    async (mobile) => {
      const { config } = makeUnit();
      assert(config);
      const { host, powerCalls } = await mountServer({
        unit: makeUnit({
          config: {
            ...config,
            pendingRestart: true,
            pendingRestartReasons: ["variables", "ports"],
          },
        }),
        mobile,
        allow: (action) => action !== "power.restart",
      });
      const trigger = [...host.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Restart needed"),
      );
      expect(trigger?.textContent).toContain("Review");
      expect(host.querySelector('[role="alert"]')).toBeNull();
      await act(async () => trigger?.click());
      const dialog = document.querySelector(mobile ? '[role="dialog"]' : '[role="alertdialog"]');
      const areas = dialog?.querySelectorAll('ul[aria-label="Changes on restart"] > li');
      expect(Array.from(areas ?? [], (item) => item.textContent)).toEqual(["Variables", "Ports"]);
      const restart = [...(dialog?.querySelectorAll("button") ?? [])].find((button) =>
        button.textContent?.startsWith("Restart"),
      );
      expect(restart?.disabled).toBe(true);
      await act(async () => restart?.click());
      expect(powerCalls).toEqual([]);
    },
  );

  it("requires explicit confirmation before running destructive Stop in Power sheet", async () => {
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
    const badge = host.querySelector<HTMLElement>('[data-slot="badge"]');
    const trigger = badge?.closest<HTMLElement>('[data-slot="tooltip-trigger"]');
    expect(trigger?.tabIndex).toBe(0);
    expect(badge?.textContent).toContain("Running");
    expect(badge?.textContent).toContain("6h");
    expect(badge?.textContent).toContain(" for 6 h");
    expect(host.textContent).not.toContain("Last seen");
  });

  it("dims pending domain globes without inline Pending labels or desktop popover subtexts", async () => {
    const pendingDomain = makeDomain("auth.xpdustry.com", {
      certificate: {
        state: "pending",
        reason: null,
        notAfter: null,
        issuer: null,
        checkedAt: null,
      },
    });
    const port: Schemas["UnitPort"] = {
      id: "prt_1",
      unitId: UNIT,
      containerPort: 8080,
      hostPort: null,
      protocol: "tcp",
      http: true,
      createdAt: "2026-11-23T00:00:00Z",
    };
    const { host } = await mountServer({
      mobile: false,
      tab: "overview",
      ports: [port],
      domains: [pendingDomain],
    });
    const copyButton = await until(() => {
      const found = host.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy auth.xpdustry.com, public domain"]',
      );
      expect(found).not.toBeNull();
      return found;
    });
    expect(copyButton?.getAttribute("aria-description")).toBe("Certificate pending");
    const globe = copyButton?.querySelector('[data-certificate="pending"]');
    expect(globe?.className).toContain("text-muted-foreground/65");
    expect(globe?.className).not.toContain("text-addr-domain");
    expect(host.querySelector("header")?.textContent).not.toContain("Pending");

    const more = host.querySelector<HTMLButtonElement>('button[aria-label="All addresses"]');
    expect(more).not.toBeNull();
    await act(async () => {
      more?.click();
    });
    const popover = document.querySelector('[data-slot="popover-content"]');
    expect(popover?.textContent).toContain("auth.xpdustry.com");
    expect(popover?.textContent).toContain("survival:8080");
    expect(popover?.textContent).not.toContain("Private to project");
    const touchStatus = popover?.querySelector("[data-touch-status]");
    expect(touchStatus?.textContent).toBe("Certificate pending");
    expect(touchStatus?.className).toContain("hidden");
    expect(touchStatus?.className).toContain("[@media(hover:none)]:block");

    await act(async () => {
      more?.click();
    });
  });

  it("distinguishes waiting_for_dns, failed, redirect, and active domain states", async () => {
    const waiting = makeDomain("wait.xpdustry.com", { acmeState: "waiting_for_dns" });
    const failed = makeDomain("bad.xpdustry.com", {
      certificate: {
        state: "failed",
        reason: "Rate limited",
        notAfter: null,
        issuer: null,
        checkedAt: null,
      },
    });
    const redirect = makeDomain("old.xpdustry.com", {
      redirect: { to: "https://new.xpdustry.com", status: 301, preservePath: true },
    });
    const { host } = await mountServer({
      mobile: false,
      tab: "overview",
      domains: [failed, waiting, redirect],
    });
    const failedBtn = await until(() => {
      const found = host.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy bad.xpdustry.com, public domain"]',
      );
      expect(found).not.toBeNull();
      return found;
    });
    expect(failedBtn?.getAttribute("aria-description")).toBe("Certificate failed");
    expect(failedBtn?.querySelector('[data-certificate="failed"]')?.className).toContain(
      "text-destructive-foreground",
    );
    expect(host.textContent).toContain("TLS failed");

    const more = host.querySelector<HTMLButtonElement>('button[aria-label="All addresses"]');
    await act(async () => {
      more?.click();
    });
    const popover = document.querySelector('[data-slot="popover-content"]');
    const waitBtn = popover?.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy wait.xpdustry.com, public domain"]',
    );
    expect(waitBtn?.getAttribute("aria-description")).toBe("Waiting for DNS");
    expect(waitBtn?.querySelector('[data-certificate="waiting_for_dns"]')?.className).toContain(
      "text-muted-foreground/65",
    );
    const redirectBtn = popover?.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy old.xpdustry.com, public domain"]',
    );
    expect(redirectBtn?.getAttribute("aria-description")).toBe("HTTPS redirect");
    expect(redirectBtn?.querySelector('[data-certificate="active"]')?.className).toContain(
      "text-addr-domain",
    );
    await act(async () => {
      more?.click();
    });
  });

  it("lights up active domain globes and shows Last seen only when stopped", async () => {
    const activeDomain = makeDomain("play.xpdustry.com");
    const { host } = await mountServer({
      mobile: false,
      tab: "overview",
      unit: makeUnit({
        observedState: "stopped",
        wantedState: "stopped",
        runtime: {
          cause: null,
          runId: null,
          observedAt: "2026-12-10T11:00:00Z",
          startedAt: null,
          ready: false,
          readyAt: null,
          readinessProbe: null,
        },
      }),
      domains: [activeDomain],
    });
    const copyButton = await until(() => {
      const found = host.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy play.xpdustry.com, public domain"]',
      );
      expect(found).not.toBeNull();
      return found;
    });
    expect(copyButton?.getAttribute("aria-description")).toBeNull();
    const globe = copyButton?.querySelector('[data-certificate="active"]');
    expect(globe?.className).toContain("text-addr-domain");
    const badge = host.querySelector('[data-slot="badge"]');
    expect(badge?.textContent).toBe("Stopped");
    expect(host.textContent).toContain("Last seen");
  });
});
