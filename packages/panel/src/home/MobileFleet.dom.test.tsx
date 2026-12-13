import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { SidebarProvider } from "../ui/shadcn/sidebar.tsx";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { Home } from "./Home.tsx";

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const PRJ_MINDUSTRY = "prj_01m83gn9e8ef7bz15dxksj99sv";
const PRJ_WEBSITES = "prj_01m83gn9e8ef7bz15dxksj99sw";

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

const PROJECTS: ReadonlyArray<Schemas["Project"]> = [
  {
    id: PRJ_WEBSITES,
    organisationId: ORG,
    name: "websites",
    subnet: "10.42.2.0/24",
    revision: 1,
    createdAt: "2026-11-23T00:00:00Z",
  },
  {
    id: PRJ_MINDUSTRY,
    organisationId: ORG,
    name: "mindustry",
    subnet: "10.42.1.0/24",
    revision: 1,
    createdAt: "2026-11-23T00:00:00Z",
  },
];

const unit = (
  projectId: string,
  name: string,
  observedState: Schemas["Unit"]["observedState"],
  cause: string | null = null,
): Schemas["Unit"] => ({
  id: `unt_${name}`,
  projectId,
  name,
  kind: "game",
  recipeId: null,
  bridgeIp: "10.42.1.2",
  limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 },
  wantedState: observedState === "stopped" && cause === null ? "stopped" : "running",
  observedState,
  runtime: {
    cause,
    runId: null,
    observedAt: null,
    startedAt: null,
    ready: observedState === "running",
    readyAt: null,
    readinessProbe: null,
  },
  setup: null,
  config: null,
  startsAfter: [],
  revision: 1,
  createdAt: "2026-11-23T00:00:00Z",
});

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

const typed = (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

const mount = async ({
  mobile = true,
  allowed = [],
  projects = PROJECTS,
  unitsByProject = {
    [PRJ_WEBSITES]: [unit(PRJ_WEBSITES, "docs", "running")],
    [PRJ_MINDUSTRY]: [
      unit(PRJ_MINDUSTRY, "survival", "running"),
      unit(PRJ_MINDUSTRY, "backend", "halted", "Out of memory"),
    ],
  },
}: {
  readonly mobile?: boolean;
  readonly allowed?: ReadonlyArray<string>;
  readonly projects?: ReadonlyArray<Schemas["Project"]>;
  readonly unitsByProject?: Readonly<Record<string, ReadonlyArray<Schemas["Unit"]>>>;
} = {}) => {
  setMobile(mobile);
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
    if (path === `/v1/orgs/${ORG}/projects`) {
      return json({ cursor: "c1", projects });
    }
    if (path.endsWith("/units")) {
      const id = path.split("/").at(-2) ?? "";
      return json({ cursor: "c1", units: unitsByProject[id] ?? [] });
    }
    if (path.endsWith("/alerts")) return json({ cursor: "c1", alerts: [] });
    if (path.endsWith("/operations"))
      return json({ cursor: "c1", operations: [], nextBefore: null });
    return json({ cursor: "c1" });
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <MeContext value={ME}>
          <TooltipProvider>
            <SidebarProvider>
              <Home org={ORG} />
            </SidebarProvider>
          </TooltipProvider>
        </MeContext>
      </QueryClientProvider>,
    ),
  );
  return {
    host,
    unmount: () => act(async () => root.unmount()),
  };
};

describe("MobileFleet Home", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    globalThis.localStorage.clear();
    document.body.innerHTML = "";
  });

  it("renders the lake banner with sidebar trigger, alerts bell, counts, honest incident link, and expandable projects", async () => {
    const view = await mount({ allowed: ["project.create", "unit.create"] });
    await until(() => {
      expect(view.host.textContent).toContain("xpdustry");
      expect(view.host.textContent).toContain("2 of 3 running");
    });

    expect(view.host.querySelector('[data-sidebar="trigger"]')).not.toBeNull();
    expect(view.host.querySelector('button[aria-label="Alerts"]')).not.toBeNull();
    expect(view.host.querySelector('button[aria-label="New project"]')).not.toBeNull();

    const incidents = view.host.querySelector('section[aria-label="Incidents"]');
    expect(incidents).not.toBeNull();
    expect(incidents?.textContent).toContain("backend");
    expect(incidents?.textContent).toContain("Out of memory");
    expect(incidents?.textContent).toContain("Inspect");
    const incidentLink = incidents?.querySelector("a");
    expect(incidentLink?.getAttribute("href")).toContain("servers/");

    // Defaults to expanding the project with an incident (mindustry)
    const mindustryToggle = [...view.host.querySelectorAll("button[aria-expanded]")].find((btn) =>
      btn.textContent?.includes("mindustry"),
    );
    expect(mindustryToggle?.getAttribute("aria-expanded")).toBe("true");
    expect(view.host.textContent).toContain("survival");
    expect(view.host.textContent).toContain("Open mindustry");

    // Collapsing mindustry hides its inline servers, expanding websites reveals docs
    await press(mindustryToggle);
    expect(mindustryToggle?.getAttribute("aria-expanded")).toBe("false");
    expect(view.host.textContent).not.toContain("Open mindustry");

    const websitesToggle = [...view.host.querySelectorAll("button[aria-expanded]")].find((btn) =>
      btn.textContent?.includes("websites"),
    );
    await press(websitesToggle);
    expect(websitesToggle?.getAttribute("aria-expanded")).toBe("true");
    expect(view.host.textContent).toContain("docs");
    expect(view.host.textContent).toContain("Open websites");

    await view.unmount();
  });

  it("omits incidents when all servers are healthy and filters servers while auto-expanding matches", async () => {
    const view = await mount({
      unitsByProject: {
        [PRJ_WEBSITES]: [unit(PRJ_WEBSITES, "docs", "running")],
        [PRJ_MINDUSTRY]: [unit(PRJ_MINDUSTRY, "survival", "running")],
      },
    });
    await until(() => expect(view.host.textContent).toContain("2 of 2 running"));
    expect(view.host.querySelector('section[aria-label="Incidents"]')).toBeNull();

    const filter = view.host.querySelector<HTMLInputElement>(
      'input[aria-label="Filter projects and servers"]',
    );
    if (filter === null) throw new Error("missing filter input");
    await typed(filter, "survival");
    expect(view.host.textContent).toContain("survival");
    expect(view.host.textContent).not.toContain("docs");

    const toggle = view.host.querySelector("button[aria-expanded=true]");
    await press(toggle);
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(view.host.textContent).not.toContain("Open mindustry");
    await typed(filter, "surv");
    expect(view.host.textContent).toContain("Open mindustry");
    await typed(filter, "nonexistent");
    expect(view.host.textContent).toContain("No projects or servers match");

    await view.unmount();
  });

  it("keeps desktop Home intact when not on mobile", async () => {
    const view = await mount({ mobile: false });
    await until(() => expect(view.host.textContent).toContain("xpdustry"));
    expect(view.host.querySelector('[data-sidebar="trigger"]')).toBeNull();
    expect(view.host.querySelector('section[aria-label="Incidents"]')).toBeNull();
    expect(view.host.querySelectorAll('button[aria-controls^="project-panel-"]')).toHaveLength(0);
    await view.unmount();
  });
});
