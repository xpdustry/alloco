import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { lookOf, saveLook, useLooks } from "../projects/look.ts";
import { SidebarProvider } from "../ui/shadcn/sidebar.tsx";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { Home } from "./Home.tsx";
import { ProjectTile, summarise } from "./ProjectTile.tsx";

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const PROJECT = "prj_01m83gn9e8ef7bz15dxksj99sv";

const project: Schemas["Project"] = {
  id: PROJECT,
  organisationId: ORG,
  name: "mindustry-hub",
  subnet: "10.42.1.0/24",
  revision: 1,
  createdAt: "2026-11-23T00:00:00Z",
};

const server = (
  name: string,
  observedState: Schemas["Unit"]["observedState"],
): Schemas["Unit"] => ({
  id: `unt_${name}`,
  projectId: PROJECT,
  name,
  kind: "game",
  recipeId: null,
  bridgeIp: "10.42.1.2",
  limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 },
  wantedState: "running",
  observedState,
  runtime: {
    cause: null,
    runId: null,
    observedAt: null,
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
});

const UNITS = [
  server("hub-eu-1", "halted"),
  server("hub-us-1", "running"),
  server("pvp", "stopped"),
];

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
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

function Tile({
  pinned,
  onTogglePin,
}: {
  readonly pinned: boolean;
  readonly onTogglePin: () => void;
}) {
  const looks = useLooks();
  return (
    <ProjectTile
      org={ORG}
      summary={summarise(project, { state: "loaded", data: UNITS }, new Map())}
      needle=""
      only={undefined}
      look={lookOf(looks, PROJECT, project.name)}
      pinned={pinned}
      onTogglePin={onTogglePin}
    />
  );
}

const mount = async (pinned = false, allowed: ReadonlyArray<string> = []) => {
  const rename = vi.fn((_body: unknown) => json({ project, cursor: "c2" }));
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.method === "PATCH") return rename(await request.json());
    const body: { readonly checks: ReadonlyArray<Schemas["Check"]> } = await request.json();
    return json({
      cursor: "c1",
      decisions: body.checks.map((check) =>
        allowed.includes(check.action)
          ? { status: "allow", reason: null, missing: [], extendUrl: null }
          : { status: "deny", reason: "Not allowed.", missing: [], extendUrl: null },
      ),
    });
  });
  const toggled = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <TooltipProvider>
          <Tile pinned={pinned} onTogglePin={toggled} />
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  const items = () => [...document.body.querySelectorAll('[role="menuitem"]')];
  const item = (name: string) => items().find((each) => each.textContent?.trim() === name);
  return {
    host,
    toggled,
    rename,
    items,
    item,
    openMenu: () => press(host.querySelector('[aria-label="Actions for mindustry-hub"]')),
    unmount: () => act(async () => root.unmount()),
  };
};

describe("ProjectTile", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    saveLook(PROJECT, null);
    globalThis.localStorage.clear();
    document.body.innerHTML = "";
  });

  it("keeps the health bar, one link per server, and drops the server list", async () => {
    const tile = await mount();
    const bar = tile.host.querySelector('[aria-label="Servers"]');
    expect(bar?.querySelectorAll('[role="listitem"]')).toHaveLength(3);
    expect(
      [...(bar?.querySelectorAll("a") ?? [])].map((link) => link.getAttribute("aria-label")),
    ).toEqual(["hub-eu-1, Halted", "hub-us-1, Running", "pvp, Stopped"]);
    expect(tile.host.querySelector('[aria-label="Servers in this project"]')).toBeNull();
    expect(tile.host.textContent).toContain("1/3");
    expect(tile.host.textContent).toContain("Waiting for metrics");
    expect(tile.host.textContent).not.toContain("0%");
    await tile.unmount();
  });

  it("puts Pin and Customize in its menu even without project write access", async () => {
    const tile = await mount();
    await tile.openMenu();
    await vi.waitFor(() => expect(tile.items().length).toBeGreaterThan(0));
    expect(tile.items().map((each) => each.textContent?.trim())).toEqual([
      "Pin to sidebar",
      "Customize…",
    ]);
    await press(tile.item("Pin to sidebar"));
    expect(tile.toggled).toHaveBeenCalledOnce();
    await tile.unmount();
  });

  it("offers one Customize action for both name and icon when allowed", async () => {
    const tile = await mount(false, ["unit.create", "project.update"]);
    await tile.openMenu();
    await vi.waitFor(() => expect(tile.items().length).toBe(3));
    expect(tile.items().map((each) => each.textContent?.trim())).toEqual([
      "Pin to sidebar",
      "New server",
      "Customize…",
    ]);
    await tile.unmount();
  });

  it("marks a pinned tile and offers to unpin it", async () => {
    const tile = await mount(true);
    expect(tile.host.querySelector('[aria-label="Pinned"]')).not.toBeNull();
    await tile.openMenu();
    await vi.waitFor(() => expect(tile.item("Unpin from sidebar")).toBeDefined());
    await tile.unmount();
  });

  it("picks an icon and a colour, and keeps them for this browser", async () => {
    const tile = await mount();
    await tile.openMenu();
    await vi.waitFor(() => expect(tile.item("Customize…")).toBeDefined());
    await press(tile.item("Customize…"));
    await vi.waitFor(() => expect(document.body.querySelector("form input")).toBeNull());
    const search = document.body.querySelector<HTMLInputElement>(
      'input[aria-label="Search icons"]',
    );
    if (search === null) throw new Error("the picker has no search");
    await typed(search, "terraria");
    expect(document.body.textContent).toContain('No icons match "terraria".');
    await typed(search, "redis");
    await press(document.body.querySelector('input[aria-label="layers"]'));
    await press(document.body.querySelector('input[aria-label="Violet"]'));
    const save = [...document.body.querySelectorAll("button")].find(
      (each) => each.textContent?.trim() === "Save",
    );
    await press(save);
    expect(JSON.parse(globalThis.localStorage.getItem("alloco:project-looks") ?? "{}")).toEqual({
      [PROJECT]: { icon: "layers", color: "violet" },
    });
    await tile.unmount();
  });

  it("saves local appearance only after rename succeeds, retaining the draft on error", async () => {
    const tile = await mount(false, ["project.update"]);
    await tile.openMenu();
    await vi.waitFor(() => expect(tile.item("Customize…")).toBeDefined());
    await press(tile.item("Customize…"));
    const field = document.body.querySelector<HTMLInputElement>("form input");
    if (field === null) throw new Error("Missing project name");
    await vi.waitFor(() => expect(field.disabled).toBe(false));
    await typed(field, "  campfire  ");
    await press(document.body.querySelector('input[aria-label="Neutral"]'));
    const save = document.body.querySelector('button[type="submit"]');
    tile.rename.mockReturnValueOnce(new Response(null, { status: 409 }));
    await press(save);
    await vi.waitFor(() => expect(document.body.querySelector('[role="alert"]')).not.toBeNull());
    expect(tile.rename).toHaveBeenCalledWith({ name: "campfire", revision: project.revision });
    expect(globalThis.localStorage.getItem("alloco:project-looks")).toBeNull();
    expect(field.value.trim()).toBe("campfire");
    await press(save);
    await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).toBeNull());
    expect(
      JSON.parse(globalThis.localStorage.getItem("alloco:project-looks") ?? "{}"),
    ).toMatchObject({
      [PROJECT]: { color: "neutral" },
    });
    await tile.unmount();
  });

  it("returns to the suggested icon on reset", async () => {
    saveLook(PROJECT, { icon: "layers", color: "violet" });
    const tile = await mount();
    await tile.openMenu();
    await vi.waitFor(() => expect(tile.item("Customize…")).toBeDefined());
    await press(tile.item("Customize…"));
    const button = (name: string) =>
      [...document.body.querySelectorAll("button")].find(
        (each) => each.textContent?.trim() === name,
      );
    await press(button("Reset look"));
    await press(button("Save"));
    expect(lookOf(new Map(), PROJECT, project.name).icon).toBe("gamepad");
    expect(JSON.parse(globalThis.localStorage.getItem("alloco:project-looks") ?? "{}")).toEqual({});
    await tile.unmount();
  });
});

const PRJ_AUTH = "prj_01m83gn9e8ef7bz15dxksj99sw";
const PRJ_OBS = "prj_01m83gn9e8ef7bz15dxksj99sx";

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

const FLEET_PROJECTS: ReadonlyArray<Schemas["Project"]> = [
  project,
  {
    id: PRJ_AUTH,
    organisationId: ORG,
    name: "auth",
    subnet: "10.42.2.0/24",
    revision: 1,
    createdAt: "2026-11-23T00:00:00Z",
  },
  {
    id: PRJ_OBS,
    organisationId: ORG,
    name: "observability",
    subnet: "10.42.3.0/24",
    revision: 1,
    createdAt: "2026-11-23T00:00:00Z",
  },
];

const unitFor = (
  projectId: string,
  name: string,
  observedState: Schemas["Unit"]["observedState"],
  wantedState: Schemas["Unit"]["wantedState"] = observedState === "stopped" ? "stopped" : "running",
): Schemas["Unit"] => ({
  ...server(name, observedState),
  projectId,
  wantedState,
});

const mountDesktopHome = async ({
  allowed = [],
  projects = FLEET_PROJECTS,
  unitsByProject = {
    [PROJECT]: [
      unitFor(PROJECT, "hub-eu-1", "halted"),
      unitFor(PROJECT, "hub-us-1", "running"),
      unitFor(PROJECT, "pvp", "stopped"),
    ],
    [PRJ_AUTH]: [],
    [PRJ_OBS]: [unitFor(PRJ_OBS, "prometheus", "running")],
  },
  failUnits = [],
}: {
  readonly allowed?: ReadonlyArray<string>;
  readonly projects?: ReadonlyArray<Schemas["Project"]>;
  readonly unitsByProject?: Readonly<Record<string, ReadonlyArray<Schemas["Unit"]>>>;
  readonly failUnits?: ReadonlyArray<string>;
} = {}) => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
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
      if (failUnits.includes(id)) {
        return new Response(JSON.stringify({ title: "Unavailable", status: 503 }), {
          status: 503,
          headers: { "content-type": "application/problem+json" },
        });
      }
      return json({ cursor: "c1", units: unitsByProject[id] ?? [] });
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
            <SidebarProvider>
              <Home org={ORG} />
            </SidebarProvider>
          </TooltipProvider>
        </MeContext>
      </QueryClientProvider>,
    ),
  );
  const until = (check: () => void) =>
    act(async () => {
      await vi.waitFor(check, { timeout: 4_000 });
    });
  return {
    host,
    until,
    unmount: () => act(async () => root.unmount()),
  };
};

describe("Desktop Fleet Home", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    globalThis.localStorage.clear();
    document.body.innerHTML = "";
  });

  it("renders the compact Imprime header instead of lake-header, tinted project icons, and card/list views", async () => {
    const view = await mountDesktopHome({ allowed: ["project.create", "unit.create"] });
    await view.until(() => {
      expect(view.host.textContent).toContain("xpdustry");
      expect(view.host.textContent).toContain("2 running");
      expect(view.host.textContent).toContain("1 halted");
    });

    const imprime = view.host.querySelector('[data-slot="imprime"]');
    expect(imprime).not.toBeNull();
    expect(imprime?.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(view.host.querySelector(".lake-header")).toBeNull();
    expect(view.host.querySelector("h1[data-page-heading]")?.textContent).toBe("xpdustry");

    // Suggested tinted project icons render without saved localStorage overrides
    const tiles = view.host.querySelectorAll('[data-slot="card"]');
    expect(tiles).toHaveLength(3);
    const tintedIcons = view.host.querySelectorAll('span[aria-hidden][class*="ring-current/15"]');
    expect(tintedIcons).toHaveLength(3);
    expect([...tintedIcons].every((icon) => !icon.className.includes("bg-muted"))).toBe(true);

    // Switch between dense card view and dense row view
    const listButton = view.host.querySelector('button[aria-label="List view"]');
    const cardButton = view.host.querySelector('button[aria-label="Card view"]');
    expect(cardButton?.getAttribute("aria-pressed")).toBe("true");
    await press(listButton);
    expect(listButton?.getAttribute("aria-pressed")).toBe("true");
    expect(view.host.querySelectorAll("[data-project-row]")).toHaveLength(3);
    expect(view.host.querySelectorAll('[aria-label="Servers"] a')).toHaveLength(4);
    expect(globalThis.localStorage.getItem("alloco:desktop-fleet-view")).toBe("list");

    await press(cardButton);
    expect(view.host.querySelectorAll("[data-project-row]")).toHaveLength(0);
    expect(view.host.querySelectorAll('[data-slot="card"]')).toHaveLength(3);
    await view.unmount();
  });

  it("focuses local filter on / only outside editable elements and open dialogs, and clears cleanly", async () => {
    const view = await mountDesktopHome();
    await view.until(() => expect(view.host.textContent).toContain("mindustry-hub"));

    const filter = view.host.querySelector<HTMLInputElement>(
      'input[aria-label="Filter projects and servers"]',
    );
    if (filter === null) throw new Error("missing desktop filter");

    // Pressing / from body focuses the desktop filter
    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(filter);

    // Pressing / inside an editable input does NOT steal focus
    const externalInput = document.body.appendChild(document.createElement("input"));
    externalInput.focus();
    const inputEvent = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
    await act(async () => {
      externalInput.dispatchEvent(inputEvent);
    });
    expect(document.activeElement).toBe(externalInput);
    expect(inputEvent.defaultPrevented).toBe(false);

    // Pressing / while an alertdialog or dialog is open does NOT steal focus (even from body/button)
    const dialog = document.body.appendChild(document.createElement("div"));
    dialog.setAttribute("role", "alertdialog");
    const cancelBtn = dialog.appendChild(document.createElement("button"));
    cancelBtn.focus();
    await act(async () => {
      cancelBtn.dispatchEvent(
        new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(cancelBtn);

    cancelBtn.blur();
    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).not.toBe(filter);
    dialog.remove();
    externalInput.remove();

    // Filter with no matches shows EmptyState with Clear filter action that returns focus
    await typed(filter, "does-not-exist");
    expect(view.host.textContent).toContain("0 of 3");
    expect(view.host.textContent).toContain("No projects or servers match");
    const clearInEmpty = [...view.host.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Clear filter",
    );
    await press(clearInEmpty);
    expect(filter.value).toBe("");
    expect(document.activeElement).toBe(filter);
    expect(view.host.querySelectorAll('[data-slot="card"]')).toHaveLength(3);

    // State filter narrows projects, keeps failed projects visible, and toolbar Clear resets it
    await press(view.host.querySelector('button[aria-label^="Filter by state"]'));
    await view.until(() =>
      expect(
        [...document.body.querySelectorAll('[role="menuitem"]')].some(
          (item) => item.textContent?.trim() === "Attention",
        ),
      ).toBe(true),
    );
    await press(
      [...document.body.querySelectorAll('[role="menuitem"]')].find(
        (item) => item.textContent?.trim() === "Attention",
      ),
    );
    expect(view.host.textContent).toContain("1 of 3");
    expect(view.host.querySelectorAll('[data-slot="card"]')).toHaveLength(1);
    const toolbarClear = [...view.host.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Clear",
    );
    await press(toolbarClear);
    expect(view.host.querySelectorAll('[data-slot="card"]')).toHaveLength(3);
    await view.unmount();
  });

  it("preserves permissions, empty org state, and project failure banners with retry", async () => {
    const emptyView = await mountDesktopHome({ allowed: [], projects: [] });
    await emptyView.until(() => expect(emptyView.host.textContent).toContain("No projects yet"));
    expect(emptyView.host.textContent).toContain("No servers yet");
    expect(emptyView.host.querySelector('button[aria-label="New project"]')).toBeNull();
    expect(
      [...emptyView.host.querySelectorAll("button")].some(
        (btn) => btn.textContent?.trim() === "New server",
      ),
    ).toBe(false);
    await emptyView.unmount();

    const failedView = await mountDesktopHome({ failUnits: [PRJ_OBS] });
    await failedView.until(() => {
      expect(failedView.host.textContent).toContain("1 project failed to load");
      expect(failedView.host.textContent).toContain("Could not load servers");
    });
    await failedView.unmount();
  });
});
