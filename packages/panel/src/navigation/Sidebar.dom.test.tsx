import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { SidebarProvider } from "../ui/shadcn/sidebar.tsx";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { Sidebar } from "./Sidebar.tsx";

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const OTHER = "org_01m83gn9e8ef7bz15dxksj99sw";

const NONE: Schemas["Levels"] = {
  console: "none",
  power: "none",
  data: "none",
  config: "none",
  network: "none",
  access: "none",
  node: "none",
};

const meWith = (node: Partial<Schemas["Levels"]>): Schemas["Me"] => ({
  cursor: "c1",
  person: { id: "per_01m83gn9e8ef7bz15dxksj99sv", username: "phinner" },
  sessionId: null,
  tokenId: null,
  node: { ...NONE, ...node },
});

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const decision = (allowed: boolean): Schemas["CapabilityDecision"] =>
  allowed
    ? { status: "allow", reason: null, missing: [], extendUrl: null }
    : { status: "deny", reason: "Not allowed.", missing: [], extendUrl: null };

const PROJECT = "prj_01m83gn9e8ef7bz15dxksj99sv";

const answer = async (
  request: Request,
  allowed: ReadonlyArray<string>,
  projects: ReadonlyArray<Schemas["Project"]>,
) => {
  const path = new URL(request.url).pathname;
  if (path === "/v1/checks") {
    const body: { readonly checks: ReadonlyArray<Schemas["Check"]> } = await request.json();
    return json({
      cursor: "c1",
      decisions: body.checks.map((check) => decision(allowed.includes(check.action))),
    });
  }
  if (path === "/v1/orgs") {
    return json({
      cursor: "c1",
      organisations: [
        { id: ORG, name: "xpdustry" },
        { id: OTHER, name: "fish" },
      ],
    });
  }
  if (path === "/v1/system/update")
    return json({
      supported: true,
      inProgress: false,
      needsRecovery: false,
      available: { version: "1.2.3", upToDate: false },
    });
  if (path === "/v1/node") return json({ cursor: "c1", node: { name: "xn4", addresses: [] } });
  if (path === "/v1/healthz") return json({ status: "ok", version: "0.9.0", buildId: "b1" });
  if (path.endsWith("/projects")) return json({ cursor: "c1", projects });
  if (path.endsWith("/units")) return json({ cursor: "c1", units: [] });
  return json({ cursor: "c1", incoming: [], outgoing: [] });
};

/** What a screen reader reads: the text, without what is hidden from it. */
const spoken = (element: Element) => {
  const copy = element.cloneNode(true);
  if (!(copy instanceof Element)) return "";
  for (const hidden of copy.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
  return copy.textContent?.trim() ?? "";
};

const until = (seen: () => void) =>
  act(async () => {
    await vi.waitFor(seen);
  });

const press = (target: Element) =>
  act(async () => {
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });

const mount = async (
  me: Schemas["Me"],
  allowed: ReadonlyArray<string> = [],
  open = true,
  projects: ReadonlyArray<Schemas["Project"]> = [],
) => {
  vi.stubGlobal("fetch", (request: Request) => answer(request, allowed, projects));
  globalThis.history.replaceState(null, "", `/o/${ORG}`);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <TooltipProvider>
          <SidebarProvider defaultOpen={open}>
            <Sidebar me={me} org={ORG} route={{ page: "home", org: ORG }} />
          </SidebarProvider>
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
  const card = () =>
    host.querySelector<HTMLButtonElement>(
      '[data-slot="sidebar-footer"] button[aria-haspopup="menu"]',
    );
  await until(() => expect(card()?.textContent).toContain("xpdustry"));
  const items = () => [...document.body.querySelectorAll('[role="menuitem"]')].map(spoken);
  const item = (name: string) =>
    [...document.body.querySelectorAll('[role="menuitem"]')].find((each) => spoken(each) === name);
  return {
    host,
    card,
    items,
    item,
    open: async () => {
      const trigger = card();
      if (trigger === null) throw new Error("the sidebar has no context card");
      await press(trigger);
      await until(() => expect(items()).toContain("Sign out"));
    },
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
};

describe("Sidebar (7C)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    globalThis.localStorage.clear();
    document.body.innerHTML = "";
  });

  it("shows Fleet, Activity and Recipes to everyone, and no Node outside the card", async () => {
    const sidebar = await mount(meWith({}));
    const header = sidebar.host.querySelector('[data-slot="sidebar-header"]');
    expect(header?.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(header?.textContent?.trim()).toBe("alloco");
    expect(header?.querySelector('[data-slot="alloco-logo"]')?.getAttribute("data-open")).toBe(
      "true",
    );
    const links = [...sidebar.host.querySelectorAll("a")].map((each) => each.textContent?.trim());
    expect(links).toEqual(expect.arrayContaining(["Fleet", "Activity", "Recipes"]));
    expect(links).not.toContain("Node");
    await sidebar.unmount();
  });

  it("tucks the wordmark into its A on a collapsed rail", async () => {
    const sidebar = await mount(meWith({}), [], false);
    const logo = sidebar.host.querySelector('[data-slot="alloco-logo"]');
    expect(logo?.getAttribute("data-open")).toBe("false");
    expect(logo?.textContent?.trim()).toBe("alloco");
    await sidebar.unmount();
  });

  it("names the organisation and who is signed in on one card", async () => {
    const sidebar = await mount(meWith({}));
    expect(sidebar.card()?.getAttribute("aria-label")).toBe(
      "xpdustry as phinner: organisations, node and account",
    );
    expect(sidebar.card()?.textContent).toContain("phinner");
    await sidebar.unmount();
  });

  it("opens one menu with the organisations, the account and the node's version", async () => {
    const sidebar = await mount(meWith({}));
    await sidebar.open();
    expect(sidebar.items()).toEqual([
      "xpdustry",
      "fish",
      "All organisations",
      "Account & tokens",
      "Sign out",
    ]);
    await until(() => expect(document.body.textContent).toContain("alloco 0.9.0"));
    expect(document.body.textContent).toContain("xn4");
    await sidebar.unmount();
  });

  it("switches organisation from the menu", async () => {
    const sidebar = await mount(meWith({}));
    await sidebar.open();
    const fish = sidebar.item("fish");
    if (fish === undefined) throw new Error("fish is not listed");
    await press(fish);
    expect(globalThis.location.pathname).toBe("/o/5dxksj99sw");
    await sidebar.unmount();
  });

  it("offers a new organisation to whoever may create one", async () => {
    const sidebar = await mount(meWith({}), ["org.create"]);
    await sidebar.open();
    await until(() => expect(sidebar.items()).toContain("New organisation"));
    await sidebar.unmount();
  });

  it("links node admins to a checked release without offering it to viewers", async () => {
    const admin = await mount(meWith({ node: "full" }));
    await until(() =>
      expect(admin.host.querySelector('a[href="/node/system"]')?.textContent).toContain("1.2.3"),
    );
    await admin.unmount();
    const viewer = await mount(meWith({ node: "read" }));
    expect(viewer.host.querySelector('a[href="/node/system"]')).toBeNull();
    await viewer.unmount();
  });

  it("opens the node's health for whoever reads the node", async () => {
    const sidebar = await mount(meWith({ node: "read" }));
    await sidebar.open();
    const node = sidebar.item("Node");
    if (node === undefined) throw new Error("Node is not offered");
    await press(node);
    expect(globalThis.location.pathname).toBe("/node");
    await sidebar.unmount();
  });

  it("opens the node's people for whoever reads only access on the node", async () => {
    const sidebar = await mount(meWith({ access: "read" }));
    await sidebar.open();
    const node = sidebar.item("Node");
    if (node === undefined) throw new Error("Node is not offered");
    await press(node);
    expect(globalThis.location.pathname).toBe("/node/people");
    await sidebar.unmount();
  });

  it("offers the same project shortcuts as the touch menu and reflects pins", async () => {
    const project: Schemas["Project"] = {
      id: PROJECT,
      organisationId: ORG,
      name: "survival",
      subnet: "10.42.1.0/24",
      revision: 1,
      createdAt: "2026-11-23T00:00:00Z",
    };
    const sidebar = await mount(meWith({}), ["unit.create", "project.update"], true, [project]);
    await until(() =>
      expect(sidebar.host.querySelector('[aria-label="Actions for survival"]')).not.toBeNull(),
    );
    expect(sidebar.host.querySelector('[aria-label="Pinned"]')).toBeNull();
    const trigger = sidebar.host.querySelector('[aria-label="Actions for survival"]');
    if (trigger === null) throw new Error("project menu missing");
    const actions = sidebar.host.querySelector("[data-project-shortcuts]");
    await until(() =>
      expect(actions?.querySelector('[aria-label="New server in survival"]')).not.toBeNull(),
    );
    expect(actions?.querySelector('[aria-label="Pin survival to sidebar"]')).not.toBeNull();
    expect(actions?.querySelector('[aria-label="Customize survival"]')).not.toBeNull();
    await press(trigger);
    await until(() => expect(sidebar.items()).toContain("Customize…"));
    expect(sidebar.items()).toEqual(["Pin to sidebar", "New server", "Customize…"]);
    const pin = sidebar.item("Pin to sidebar");
    if (pin === undefined) throw new Error("pin item missing");
    await press(pin);
    await until(() => expect(sidebar.host.querySelector('[aria-label="Pinned"]')).not.toBeNull());
    await sidebar.unmount();
  });

  it("keeps project and account names available in the collapsed rail", async () => {
    const project: Schemas["Project"] = {
      id: PROJECT,
      organisationId: ORG,
      name: "mail",
      subnet: "10.42.1.0/24",
      revision: 1,
      createdAt: "2026-11-23T00:00:00Z",
    };
    const sidebar = await mount(meWith({ node: "full" }), ["share.list"], false, [project]);
    await until(() => expect(sidebar.host.querySelector('a[href="/node/system"]')).not.toBeNull());
    await until(() =>
      expect(sidebar.host.querySelector("[data-sidebar-project] a")).not.toBeNull(),
    );

    const frame = sidebar.host.querySelector('[data-slot="sidebar"]');
    expect(frame?.getAttribute("data-collapsible")).toBe("icon");

    const projectLink = sidebar.host.querySelector("[data-sidebar-project] a");
    if (projectLink === null) throw new Error("project link missing");
    expect(spoken(projectLink)).toBe("mail");
    const card = sidebar.card();
    expect(card?.getAttribute("aria-label")).toBe(
      "xpdustry as phinner: organisations, node and account",
    );
    await sidebar.unmount();
  });
});
