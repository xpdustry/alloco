import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import type { ProjectTab } from "../navigation/router.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { ProjectPage } from "./ProjectPage.tsx";

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const PROJECT = "prj_01m83gn9e8ef7bz15dxksj99sv";

const NONE: Schemas["Levels"] = {
  console: "none",
  power: "none",
  data: "none",
  config: "none",
  network: "none",
  access: "none",
  node: "none",
};

const ME: Schemas["Me"] = {
  cursor: "c1",
  person: { id: "per_01m83gn9e8ef7bz15dxksj99sv", username: "phinner" },
  sessionId: null,
  tokenId: null,
  node: NONE,
};

const PROJECT_DATA: Schemas["Project"] = {
  id: PROJECT,
  organisationId: ORG,
  name: "mindustry",
  subnet: "10.42.1.0/24",
  revision: 1,
  createdAt: "2026-11-23T00:00:00Z",
};

const UNITS: ReadonlyArray<Schemas["Unit"]> = [
  {
    id: "unt_survival",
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
      observedAt: "2026-11-23T00:00:00Z",
      startedAt: "2026-11-23T00:00:00Z",
      ready: true,
      readyAt: "2026-11-23T00:00:00Z",
      readinessProbe: null,
    },
    setup: null,
    config: null,
    startsAfter: [],
    revision: 1,
    createdAt: "2026-11-23T00:00:00Z",
  },
  {
    id: "unt_backend",
    projectId: PROJECT,
    name: "backend",
    kind: "app",
    recipeId: null,
    bridgeIp: "10.42.1.3",
    limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 },
    wantedState: "running",
    observedState: "halted",
    runtime: {
      cause: "Exited with code 137",
      runId: null,
      observedAt: "2026-11-23T00:00:00Z",
      startedAt: null,
      ready: false,
      readyAt: null,
      readinessProbe: null,
    },
    setup: null,
    config: null,
    startsAfter: [],
    revision: 1,
    createdAt: "2026-11-23T00:00:00Z",
  },
];

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const setMobile = (mobile: boolean) => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: mobile && query.includes("767px"),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
};

const until = (seen: () => void) =>
  act(async () => {
    await vi.waitFor(seen, { timeout: 4_000 });
  });

const press = (target: Element | null | undefined) =>
  act(async () => {
    target?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });

const mount = async ({
  mobile = true,
  tab = "servers",
  allowed = ["network.read", "unit.create"],
}: {
  readonly mobile?: boolean;
  readonly tab?: ProjectTab;
  readonly allowed?: ReadonlyArray<string>;
} = {}) => {
  setMobile(mobile);
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/checks") {
      const body: { readonly checks: ReadonlyArray<Schemas["Check"]> } = await request.json();
      return json({
        cursor: "c1",
        decisions: body.checks.map((check) =>
          allowed.includes(check.action)
            ? { status: "allow", reason: null, missing: [], extendUrl: null }
            : { status: "deny", reason: "Not allowed.", missing: [], extendUrl: null },
        ),
      });
    }
    if (path === `/v1/orgs/${ORG}`) {
      return json({ cursor: "c1", organisation: { id: ORG, name: "xpdustry" } });
    }
    if (path === `/v1/projects/${PROJECT}`) {
      return json({ cursor: "c1", project: PROJECT_DATA });
    }
    if (path === `/v1/projects/${PROJECT}/units`) {
      return json({ cursor: "c1", units: UNITS });
    }
    if (path === "/v1/units/unt_survival/ports") {
      return json({
        cursor: "c1",
        ports: [
          {
            id: "prt_1",
            unitId: "unt_survival",
            name: "game",
            containerPort: 6567,
            hostPort: 25565,
            protocol: "tcp",
          },
        ],
      });
    }
    if (path.endsWith("/ports")) return json({ cursor: "c1", ports: [] });
    if (path.endsWith("/domains")) return json({ cursor: "c1", domains: [] });
    if (path === "/v1/node") {
      return json({ cursor: "c1", node: { name: "xn4", addresses: ["203.0.113.7"] } });
    }
    return json({ cursor: "c1" });
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <MeContext value={ME}>
          <TooltipProvider>
            <ProjectPage org={ORG} project={PROJECT} tab={tab} />
          </TooltipProvider>
        </MeContext>
      </QueryClientProvider>,
    ),
  );
  return {
    host,
    writeText,
    unmount: () => act(async () => root.unmount()),
  };
};

describe("Mobile ProjectPage & Fleet", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    globalThis.localStorage.clear();
    document.body.innerHTML = "";
  });

  it("renders compact mobile header with back to Fleet, flat server list, attention filter, and address copy", async () => {
    const view = await mount();
    await until(() => {
      expect(view.host.textContent).toContain("mindustry");
      expect(view.host.querySelector('button[aria-label="Details for survival"]')).not.toBeNull();
    });

    const back = view.host.querySelector('a[aria-label="Back to Fleet"]');
    expect(back).not.toBeNull();
    expect(back?.getAttribute("href")).toContain("/o/");

    expect(view.host.textContent).toContain("xpdustry");
    expect(view.host.textContent).toContain("1 of 2 running");
    expect(view.host.textContent).not.toContain("Exited with code 137");

    expect(view.host.querySelector('[aria-label="Server view"]')).toBeNull();
    await press(view.host.querySelector('button[aria-label="Details for survival"]'));
    await until(() => expect(view.host.textContent).toContain("203.0.113.7:25565"));
    // Address copy works without navigating
    const copy = view.host.querySelector('button[aria-label^="Copy 203.0.113.7:25565"]');
    expect(copy).not.toBeNull();
    await press(copy);
    expect(view.writeText).toHaveBeenCalledWith("203.0.113.7:25565");

    // Attention filter narrows the flat list to halted server only
    const urgent = view.host.querySelector('button[aria-label="Needs attention, 1 server"]');
    expect(urgent).not.toBeNull();
    await press(urgent);
    expect(view.host.textContent).toContain("backend");
    expect(view.host.textContent).not.toContain("survival");
    expect(urgent?.getAttribute("aria-pressed")).toBe("true");
    await press(urgent);
    expect(view.host.textContent).toContain("survival");

    await view.unmount();
  });

  it("renders flat mobile addresses list on the network tab with address copy", async () => {
    const view = await mount({ tab: "network" });
    await until(() => expect(view.host.textContent).toContain("203.0.113.7:25565"));
    expect(view.host.querySelector("table")).toBeNull();
    const addresses = view.host.querySelector('ul[aria-label="Addresses"]');
    expect(addresses?.querySelectorAll("li")).toHaveLength(2);
    const group = addresses?.querySelector("li");
    expect(group?.querySelectorAll("a")).toHaveLength(1);
    expect(group?.querySelector("a")?.textContent).toBe("survival");
    expect(group?.textContent).toContain("Container port6567");
    expect(group?.textContent).toContain("survival:6567");

    const copy = view.host.querySelector('button[aria-label^="Copy 203.0.113.7:25565"]');
    await press(copy);
    expect(view.writeText).toHaveBeenCalledWith("203.0.113.7:25565");

    await view.unmount();
  });

  it("keeps desktop ProjectPage intact when not on mobile", async () => {
    const view = await mount({ mobile: false });
    await until(() => expect(view.host.querySelector('[aria-label="Server view"]')).not.toBeNull());
    expect(view.host.querySelector('a[aria-label="Back to Fleet"]')).toBeNull();
    expect(view.host.textContent).toContain("mindustry");
    await view.unmount();
  });
});
