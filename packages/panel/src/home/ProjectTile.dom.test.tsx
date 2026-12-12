import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { DEFAULT_LOOK, lookOf, useLooks } from "../projects/look.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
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
      look={lookOf(looks, PROJECT)}
      pinned={pinned}
      onTogglePin={onTogglePin}
    />
  );
}

const mount = async (pinned = false, allowed: ReadonlyArray<string> = []) => {
  vi.stubGlobal("fetch", async (request: Request) => {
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
    items,
    item,
    openMenu: () => press(host.querySelector('[aria-label="Actions for mindustry-hub"]')),
    unmount: () => act(async () => root.unmount()),
  };
};

describe("ProjectTile", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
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

  it("puts Pin and Change icon in its menu, without New server or Rename when not allowed", async () => {
    const tile = await mount();
    await tile.openMenu();
    await vi.waitFor(() => expect(tile.items().length).toBeGreaterThan(0));
    expect(tile.items().map((each) => each.textContent?.trim())).toEqual([
      "Pin to sidebar",
      "Change icon…",
    ]);
    await press(tile.item("Pin to sidebar"));
    expect(tile.toggled).toHaveBeenCalledOnce();
    await tile.unmount();
  });

  it("offers New server and Rename when allowed, without a redundant Servers entry", async () => {
    const tile = await mount(false, ["unit.create", "project.update"]);
    await tile.openMenu();
    await vi.waitFor(() => expect(tile.items().length).toBe(4));
    expect(tile.items().map((each) => each.textContent?.trim())).toEqual([
      "Pin to sidebar",
      "New server",
      "Rename",
      "Change icon…",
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
    await vi.waitFor(() => expect(tile.item("Change icon…")).toBeDefined());
    await press(tile.item("Change icon…"));
    const search = document.body.querySelector<HTMLInputElement>(
      'input[aria-label="Search icons"]',
    );
    if (search === null) throw new Error("the picker has no search");
    await typed(search, "terraria");
    expect(document.body.textContent).toContain('No icons match "terraria".');
    await typed(search, "redis");
    await press(document.body.querySelector('input[aria-label="layers"]'));
    await press(document.body.querySelector('input[aria-label="Violet"]'));
    const done = [...document.body.querySelectorAll("button")].find(
      (each) => each.textContent?.trim() === "Done",
    );
    await press(done);
    expect(JSON.parse(globalThis.localStorage.getItem("alloco:project-looks") ?? "{}")).toEqual({
      [PROJECT]: { icon: "layers", color: "violet" },
    });
    await tile.unmount();
  });

  it("forgets the look once reset to the folder in neutral", async () => {
    const tile = await mount();
    await tile.openMenu();
    await vi.waitFor(() => expect(tile.item("Change icon…")).toBeDefined());
    await press(tile.item("Change icon…"));
    const button = (name: string) =>
      [...document.body.querySelectorAll("button")].find(
        (each) => each.textContent?.trim() === name,
      );
    await press(button("Reset"));
    await press(button("Done"));
    expect(lookOf(new Map(), PROJECT)).toEqual(DEFAULT_LOOK);
    expect(JSON.parse(globalThis.localStorage.getItem("alloco:project-looks") ?? "{}")).toEqual({});
    await tile.unmount();
  });
});
