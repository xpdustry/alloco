import { Bytes } from "@alloco/contract/pure";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { portsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { keys } from "../api/keys.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { json, until as waitForRender } from "../test/dom.ts";
import { feed, NOW, server } from "../test/fleet.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { useShownAddresses } from "./Addresses.tsx";
import { ServerTable } from "./ServerTable.tsx";
import type { SortKey } from "./telemetry.ts";

type Unit = Schemas["Unit"];

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";

const processConfig = (
  image: string,
  over: Partial<NonNullable<NonNullable<Unit["config"]>["process"]>> = {},
): NonNullable<NonNullable<Unit["config"]>["process"]> => ({
  image,
  buildId: null,
  imageDigest: "sha256:" + "0".repeat(64),
  user: null,
  runsAs: { uid: 1000, gid: 1000 },
  entrypoint: null,
  cmd: null,
  workingDir: null,
  console: false,
  stopGraceSeconds: null,
  tmpfs: [],
  capAdd: [],
  shmSizeBytes: null,
  readiness: { type: "running" },
  ...over,
});

interface MountOptions {
  readonly client?: ReturnType<typeof createQueryClient>;
  readonly decide?: (check: Schemas["Check"]) => "allow" | "deny" | "fail";
  readonly ports?: Readonly<Record<string, ReadonlyArray<Schemas["UnitPort"]>>>;
  readonly domains?: Readonly<Record<string, ReadonlyArray<Schemas["Domain"]>>>;
  readonly nodeAddresses?: ReadonlyArray<string>;
}

const mount = async (content: ReactNode, options: MountOptions = {}) => {
  const client = options.client ?? createQueryClient({ retryDelay: 0 });
  const checkBatches: Array<ReadonlyArray<Schemas["Check"]>> = [];
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });

  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/checks" && request.method === "POST") {
      const body: { readonly checks: ReadonlyArray<Schemas["Check"]> } = await request.json();
      checkBatches.push(body.checks);
      if (body.checks.some((check) => options.decide?.(check) === "fail")) {
        return json({ type: "about:blank", title: "Unavailable", status: 503 }, 503);
      }
      return json({
        cursor: "c1",
        decisions: body.checks.map((check) =>
          (options.decide?.(check) ?? "deny") === "allow"
            ? { status: "allow", reason: null, missing: [], extendUrl: null }
            : { status: "deny", reason: "No.", missing: [], extendUrl: null },
        ),
      });
    }
    const portsMatch = /^\/v1\/units\/([^/]+)\/ports$/u.exec(path);
    if (portsMatch !== null) {
      return json({ cursor: "c1", ports: options.ports?.[portsMatch[1] ?? ""] ?? [] });
    }
    const domainsMatch = /^\/v1\/units\/([^/]+)\/domains$/u.exec(path);
    if (domainsMatch !== null) {
      return json({ cursor: "c1", domains: options.domains?.[domainsMatch[1] ?? ""] ?? [] });
    }
    if (path === "/v1/node") {
      return json({
        cursor: "c1",
        node: { name: "xn4", addresses: options.nodeAddresses ?? ["203.0.113.7"] },
      });
    }
    return json({ type: "about:blank", title: "Not found", status: 404 }, 404);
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
  await act(async () => {
    await vi.waitFor(() => {
      expect(checkBatches.length).toBeGreaterThan(0);
      expect(client.isFetching()).toBe(0);
      expect(
        client
          .getQueryCache()
          .findAll({ queryKey: keys.checks })
          .every((query) => query.state.status !== "pending"),
      ).toBe(true);
    });
  });
  return { host, checkBatches, writeText };
};

const until = (seen: () => void) => waitForRender(seen, 4_000);

describe("ServerTable", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("shows live readings and status across a mixed fleet without nesting controls", async () => {
    const units: ReadonlyArray<Unit> = [
      server("unt_attack", { name: "attack", kind: "game" }),
      server("unt_backend", {
        name: "backend",
        kind: "app",
        config: {
          process: processConfig("ghcr.io/xpdustry/worker:latest"),
          pinnedRecipeRevisionId: null,
          mounts: [],
          pendingRestart: true,
          pendingRestartReasons: ["variables"],
          restartNotes: [],
        },
      }),
      server("unt_database", {
        name: "database",
        kind: "app",
        config: {
          process: processConfig("postgres:17"),
          pinnedRecipeRevisionId: null,
          mounts: [],
          pendingRestart: false,
          pendingRestartReasons: [],
          restartNotes: [],
        },
      }),
      server("unt_hub", { name: "hub", kind: "game" }),
      server("unt_pvp", { name: "pvp", kind: "game" }),
      server("unt_sandbox", { name: "sandbox", kind: "game" }),
      server("unt_survival", { name: "survival", kind: "game" }),
      server("unt_testing", {
        name: "testing",
        kind: "game",
        wantedState: "stopped",
        observedState: "stopped",
        runtime: { ...server("x").runtime, runId: null, startedAt: null },
      }),
      server("unt_starting", {
        name: "cron",
        kind: "app",
        observedState: "starting",
        runtime: { ...server("x").runtime, cause: "Waiting for database", startedAt: null },
      }),
      server("unt_halted", {
        name: "grafana",
        kind: "app",
        observedState: "halted",
        runtime: {
          ...server("x").runtime,
          cause: "Exited with code 137",
          runId: null,
          startedAt: null,
        },
      }),
      server("unt_unexpected", {
        name: "metrics-collector-europe-west-production",
        kind: "app",
        wantedState: "running",
        observedState: "stopped",
        runtime: {
          ...server("x").runtime,
          cause: "Disk limit exceeded",
          runId: null,
          startedAt: null,
        },
      }),
    ];

    feed("unt_attack", 0, { cpuCores: 0.26, memoryBytes: 0.7 * Bytes.GiB });
    feed("unt_attack", 2, {
      cpuCores: 0.26,
      memoryBytes: 0.7 * Bytes.GiB,
      rxBytesTotal: 376 * Bytes.KiB,
      txBytesTotal: 1280 * Bytes.KiB,
    });
    // High CPU warning (75%) + high RAM danger (95%) on database
    feed("unt_database", 0, { cpuCores: 1.5, memoryBytes: 1.9 * Bytes.GiB });
    // Stale sample from earlier run on stopped server must be ignored
    feed("unt_testing", 0, { cpuCores: 1.8, memoryBytes: 1.6 * Bytes.GiB });

    const { host } = await mount(
      <ServerTable org={ORG} units={units} sort={null} onSort={() => {}} />,
      { decide: () => "allow" },
    );

    const table = host.querySelector('table[aria-label="Servers"]');
    expect(table).not.toBeNull();
    expect(host.querySelector('[data-slot="card"]')).toBeNull();

    const rows = [...host.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(11);

    // Zero nested interactive controls anywhere inside the table
    expect(table?.querySelectorAll("a a, a button, button a, button button")).toHaveLength(0);

    // Running server shows live telemetry, uptime, and exact server link name
    const attackRow = rows[0];
    expect(attackRow?.querySelector("a[data-server-row-link]")?.textContent).toBe("attack");
    expect(attackRow?.textContent).toContain("Running");
    expect(attackRow?.textContent).toContain("4d");
    expect(attackRow?.textContent).toContain("13%");
    expect(attackRow?.textContent).toContain("828 KiB/s");

    // Pending restart stays visible on row
    expect(rows[1]?.textContent).toContain("Restart needed");

    // High CPU and memory readings colour independently
    const dbRow = rows[2];
    expect(dbRow?.querySelector(".text-warning-foreground")?.textContent).toBe("75%");
    expect(dbRow?.querySelector(".text-destructive-foreground")?.textContent).toBe("95%");

    // Active server awaiting first sample has a distinct missing-reading state
    const hubRow = rows[3];
    expect(hubRow?.textContent).toContain("No reading yet");
    expect(hubRow?.textContent).toContain("2 cores cap");

    // Stopped server ignores stale samples and has no uptime
    const stoppedRow = rows[7];
    expect(stoppedRow?.querySelector("time")).toBeNull();
    expect(stoppedRow?.textContent).not.toContain("90%");
    expect(stoppedRow?.textContent).toContain("Off");

    // Busy server shows progress hint across telemetry columns
    const startingRow = rows[8];
    expect(startingRow?.textContent).toContain("Starting");
    expect(startingRow?.textContent).toContain("Waiting for database");

    // Show the failure state without crash details.
    const haltedRow = rows[9];
    expect(haltedRow?.textContent).toContain("Halted");
    expect(haltedRow?.textContent).not.toContain("Exited with code 137");

    const unexpectedRow = rows[10];
    expect(unexpectedRow?.textContent).toContain("Unexpected stop");
    expect(unexpectedRow?.textContent).not.toContain("Disk limit exceeded");
  });

  it("batches console permissions and shows direct console links only where permitted", async () => {
    const allowedUnit = server("unt_allowed", { name: "survival", kind: "game" });
    const deniedUnit = server("unt_denied", { name: "database", kind: "app" });

    const { host, checkBatches } = await mount(
      <ServerTable org={ORG} units={[allowedUnit, deniedUnit]} sort={null} onSort={() => {}} />,
      {
        decide: (check) =>
          check.action === "console.read" && check.targets.unit === "unt_allowed"
            ? "allow"
            : "deny",
      },
    );

    // Console checks for both units were batched into a single POST /v1/checks request
    const consoleChecks = checkBatches.flat().filter((check) => check.action === "console.read");
    expect(consoleChecks).toHaveLength(2);
    expect(
      checkBatches.some(
        (batch) =>
          batch.some((c) => c.action === "console.read" && c.targets.unit === "unt_allowed") &&
          batch.some((c) => c.action === "console.read" && c.targets.unit === "unt_denied"),
      ),
    ).toBe(true);

    // Permitted unit has direct console shortcut; denied unit keeps an empty aligned cell
    await until(() => {
      const consoleLink = host.querySelector<HTMLAnchorElement>(
        'a[aria-label="Console for survival"]',
      );
      expect(consoleLink).not.toBeNull();
      expect(consoleLink?.getAttribute("href")).toContain("/console");
    });
    expect(host.querySelector('a[aria-label="Console for database"]')).toBeNull();

    const rows = [...host.querySelectorAll("tbody tr")];
    expect(rows[0]?.querySelector('[data-cell="console"]')).not.toBeNull();
    expect(rows[1]?.querySelector('[data-cell="console"]')).not.toBeNull();
    expect(host.querySelector("thead th:last-child")?.textContent).toBe("Console");
  });

  it("omits the console column when console.read is denied for every server", async () => {
    const units = [server("unt_a", { name: "alpha" }), server("unt_b", { name: "beta" })];
    const { host } = await mount(
      <ServerTable org={ORG} units={units} sort={null} onSort={() => {}} />,
      { decide: () => "deny" },
    );

    await until(() => {
      expect(host.querySelector('[data-cell="console"]')).toBeNull();
    });
    expect(host.querySelector('a[aria-label^="Console for "]')).toBeNull();
    expect(host.querySelector("table")?.hasAttribute("data-has-console")).toBe(false);
    expect(host.querySelectorAll("thead th")).toHaveLength(6);
  });

  it("keeps console links available when permission checks fail so the server page can retry", async () => {
    const unit = server("unt_retry", { name: "pvp" });
    const { host } = await mount(
      <ServerTable org={ORG} units={[unit]} sort={null} onSort={() => {}} />,
      { decide: () => "fail" },
    );

    await until(() => {
      const consoleLink = host.querySelector<HTMLAnchorElement>('a[aria-label="Console for pvp"]');
      expect(consoleLink).not.toBeNull();
      expect(consoleLink?.getAttribute("href")).toContain("/console");
    });
  });

  it("renders real addresses, supports copy without navigation, and respects network.read", async () => {
    const unit = server("unt_web", { name: "web", kind: "app" });
    const { host, writeText } = await mount(
      <ServerTable org={ORG} units={[unit]} sort={null} onSort={() => {}} />,
      {
        decide: (check) => (check.action === "network.read" ? "allow" : "deny"),
        ports: {
          unt_web: [
            {
              id: "prt_1",
              unitId: "unt_web",
              containerPort: 8080,
              hostPort: 25565,
              protocol: "tcp",
              http: true,
              createdAt: "2026-11-23T00:00:00Z",
            },
          ],
        },
        domains: {
          unt_web: [
            {
              id: "dom_1",
              unitId: "unt_web",
              portId: "prt_1",
              kind: "http",
              hostname: "play.example.com",
              acmeState: "active",
              dnsIntegrationId: null,
              originLock: false,
              provisionDns: false,
              proxied: false,
              dns: null,
              routeRevision: 1,
              primary: false,
              redirect: null,
              routes: [],
              verification: {
                name: "_alloco-verify.play.example.com",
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
            },
          ],
        },
      },
    );

    let copyBtn: HTMLButtonElement | null = null;
    await act(() =>
      vi.waitFor(() => {
        copyBtn = host.querySelector<HTMLButtonElement>(
          'button[aria-label="Copy play.example.com, public domain"]',
        );
        expect(copyBtn).not.toBeNull();
      }),
    );
    const extra = host.querySelector<HTMLAnchorElement>(
      'a[aria-label="View all addresses for web"]',
    );
    expect(extra).not.toBeNull();
    expect(extra?.textContent).toBe("+1");

    const beforePath = window.location.pathname;
    await act(async () => {
      copyBtn?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
      );
    });
    expect(writeText).toHaveBeenCalledWith("play.example.com");
    expect(window.location.pathname).toBe(beforePath);

    // Denied network.read must not leak cached domains
    const deniedClient = createQueryClient({ retryDelay: 0 });
    deniedClient.setQueryData(keys.domains("unt_secret"), {
      domains: [
        { kind: "http", hostname: "secret.example.com", acmeState: "active", redirect: null },
      ],
    });
    const denied = await mount(
      <ServerTable
        org={ORG}
        units={[server("unt_secret", { name: "secret" })]}
        sort={null}
        onSort={() => {}}
      />,
      { client: deniedClient, decide: () => "deny" },
    );
    expect(denied.host.textContent).not.toContain("secret.example.com");
  });

  it("ranks addresses only by what each row may show", async () => {
    const units = [
      server("unt_open", { name: "open", kind: "app" }),
      server("unt_closed", { name: "closed", kind: "app" }),
    ];
    const client = createQueryClient({ retryDelay: 0 });
    // Ports read under an earlier grant stay cached after network.read goes.
    client.setQueryData(portsQuery("unt_closed").queryKey, {
      cursor: "c0",
      ports: [
        {
          id: "prt_old",
          unitId: "unt_closed",
          containerPort: 6567,
          hostPort: 40000,
          protocol: "tcp",
          http: false,
          createdAt: "2026-11-23T00:00:00Z",
        },
      ],
    });
    function Probe() {
      const shown = useShownAddresses(units);
      return <p data-testid="shown">{JSON.stringify([...shown])}</p>;
    }
    const { host } = await mount(<Probe />, {
      client,
      decide: (check) =>
        check.action === "network.read" && check.targets.scope === "unit:unt_open"
          ? "allow"
          : "deny",
      ports: {
        unt_open: [
          {
            id: "prt_1",
            unitId: "unt_open",
            containerPort: 6567,
            hostPort: 50013,
            protocol: "tcp",
            http: false,
            createdAt: "2026-11-23T00:00:00Z",
          },
        ],
      },
    });
    await until(() =>
      expect(JSON.parse(host.textContent ?? "[]")).toEqual([
        ["unt_open", "203.0.113.7:50013"],
        ["unt_closed", "closed"],
      ]),
    );
  });

  it("preserves accessible column sorting and aria-sort state", async () => {
    const onSort = vi.fn<(next: SortKey | null) => void>();
    const unit = server("unt_sort", { name: "survival" });
    const { host } = await mount(
      <ServerTable org={ORG} units={[unit]} sort="memory" onSort={onSort} />,
      { decide: () => "deny" },
    );

    const headers = [...host.querySelectorAll("thead th")];
    const cpuHeader = headers.find((th) => th.textContent === "CPU");
    const memoryHeader = headers.find((th) => th.textContent === "Memory");
    const networkHeader = headers.find((th) => th.textContent === "Network");

    expect(cpuHeader?.getAttribute("aria-sort")).toBe("none");
    expect(memoryHeader?.getAttribute("aria-sort")).toBe("descending");
    expect(networkHeader?.getAttribute("aria-sort")).toBe("none");

    await act(async () => {
      cpuHeader?.querySelector("button")?.click();
      memoryHeader?.querySelector("button")?.click();
      networkHeader?.querySelector("button")?.click();
    });

    expect(onSort.mock.calls).toEqual([["cpu"], [null], ["network"]]);
  });
});
