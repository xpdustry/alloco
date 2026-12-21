import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { answerChecks, json, until, press } from "../test/dom.ts";
import { PHINNER } from "../test/fixtures.ts";
import { SidebarProvider } from "../ui/shadcn/sidebar.tsx";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { Sidebar } from "./Sidebar.tsx";

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const OTHER = "org_01m83gn9e8ef7bz15dxksj99sw";

const meWith = (node: Schemas["Me"]["node"]): Schemas["Me"] => ({ ...PHINNER, node });

/** What Node Admin holds on the node itself. */
const NODE_ADMIN: Schemas["Me"]["node"] = [
  "node.read",
  "node.orgs",
  "node.orgs.delete",
  "node.recipes",
  "node.operate",
  "node.settings",
  "people.read",
  "people.manage",
  "people.impersonate",
  "node.access",
];

const PROJECT = "prj_01m83gn9e8ef7bz15dxksj99sv";

/** What the node keeps pinned. */
const pinned: Array<string> = [];

const answer = async (
  request: Request,
  allowed: ReadonlyArray<string>,
  projects: ReadonlyArray<Schemas["Project"]>,
) => {
  const path = new URL(request.url).pathname;
  if (path === "/v1/checks") {
    return answerChecks(request, (check) => allowed.includes(check.action));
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
  if (path === "/v1/me/pins") {
    if (request.method !== "PUT") return json({ cursor: "c1", projects: pinned, files: [] });
    const { pin }: { readonly pin: { readonly projectId: string } } = await request.json();
    pinned.push(pin.projectId);
    return new Response(null, { status: 204 });
  }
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

const mount = async (
  me: Schemas["Me"],
  allowed: ReadonlyArray<string> = [],
  open = true,
  projects: ReadonlyArray<Schemas["Project"]> = [],
) => {
  pinned.length = 0;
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
  const trigger = (part: "header" | "footer") =>
    host.querySelector<HTMLButtonElement>(
      `[data-slot="sidebar-${part}"] button[aria-haspopup="menu"]`,
    );
  await until(() => expect(trigger("header")?.textContent).toContain("xpdustry"));
  const entries = () => [
    ...document.body.querySelectorAll('[role="menuitem"],[role="menuitemradio"]'),
  ];
  const items = () => entries().map(spoken);
  return {
    host,
    trigger,
    items,
    item: (name: string) => entries().find((each) => spoken(each) === name),
    open: async (part: "header" | "footer") => {
      const button = trigger(part);
      if (button === null) throw new Error(`missing sidebar ${part} menu`);
      await press(button);
      await until(() =>
        expect(items()).toContain(part === "header" ? "All organisations" : "Sign out"),
      );
    },
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
};

describe("Sidebar", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    globalThis.localStorage.clear();
    document.body.innerHTML = "";
  });

  it("shows Fleet, Activity and Recipes to everyone, and Node only to whoever reads it", async () => {
    const sidebar = await mount(meWith([]));
    const header = sidebar.host.querySelector('[data-slot="sidebar-header"]');
    expect(header?.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(header?.querySelector('[data-slot="alloco-logo"]')?.textContent).toBe("alloco");
    expect(header?.querySelector('[data-slot="alloco-logo"]')?.getAttribute("data-open")).toBe(
      "true",
    );
    const links = [...sidebar.host.querySelectorAll("a")].map((each) => each.textContent?.trim());
    expect(links).toEqual(expect.arrayContaining(["Fleet", "Activity", "Recipes"]));
    expect(links).not.toContain("Node");
    await sidebar.unmount();
  });

  it("remembers a collapsed rail and tucks the wordmark into its A", async () => {
    const first = await mount(meWith([]));
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true }));
    });
    expect(localStorage.getItem("alloco_sidebar")).toBe("off");
    await first.unmount();

    const sidebar = await mount(meWith([]));
    const logo = sidebar.host.querySelector('[data-slot="alloco-logo"]');
    expect(logo?.getAttribute("data-open")).toBe("false");
    expect(logo?.textContent?.trim()).toBe("alloco");
    await sidebar.unmount();
  });

  it("keeps switching at the top and account actions in the footer", async () => {
    const sidebar = await mount(meWith([]));
    expect(sidebar.trigger("header")?.getAttribute("aria-label")).toBe(
      "Switch organisation, xpdustry",
    );
    expect(sidebar.trigger("footer")?.getAttribute("aria-label")).toBe("Account menu, phinner");
    await sidebar.open("footer");
    expect(sidebar.items()).toEqual(["Account & tokens", "Sign out"]);
    await until(() => expect(document.body.textContent).toContain("alloco 0.9.0"));
    expect(document.body.textContent).toContain("xn4");
    await sidebar.unmount();
  });

  it("switches organisation from the menu", async () => {
    const sidebar = await mount(meWith([]));
    await sidebar.open("header");
    expect(sidebar.items()).toEqual(["xpdustry", "fish", "All organisations"]);
    expect(sidebar.item("xpdustry")?.getAttribute("aria-checked")).toBe("true");
    const fish = sidebar.item("fish");
    if (fish === undefined) throw new Error("fish is not listed");
    await press(fish);
    expect(globalThis.location.pathname).toBe("/o/5dxksj99sw");
    await sidebar.unmount();
  });

  it("offers a new organisation to whoever may create one", async () => {
    const sidebar = await mount(meWith([]), ["org.create"]);
    await sidebar.open("header");
    await until(() => expect(sidebar.items()).toContain("New organisation"));
    await sidebar.unmount();
  });

  it("links node admins to a checked release without offering it to viewers", async () => {
    const admin = await mount(meWith(NODE_ADMIN));
    await until(() =>
      expect(admin.host.querySelector('a[href="/node/system"]')?.textContent).toContain("1.2.3"),
    );
    await admin.unmount();
    const viewer = await mount(meWith(["node.read"]));
    expect(viewer.host.querySelector('a[href="/node/system"]')).toBeNull();
    await viewer.unmount();
  });

  it("links the node's health just above the account for whoever reads the node", async () => {
    const sidebar = await mount(meWith(["node.read"]));
    const footer = sidebar.host.querySelector('[data-slot="sidebar-footer"]');
    const node = footer?.querySelector<HTMLAnchorElement>('a[href="/node"]');
    expect(node?.textContent?.trim()).toBe("Node");
    // Node sits right above the account, and the account menu no longer repeats it.
    const order = [...(footer?.querySelectorAll("a, button") ?? [])].map(
      (each) => each.getAttribute("aria-label") ?? each.textContent?.trim(),
    );
    expect(order.slice(-2)).toEqual(["Node", "Account menu, phinner"]);
    await sidebar.open("footer");
    expect(sidebar.items()).toEqual(["Account & tokens", "Sign out"]);
    await sidebar.unmount();
  });

  it("links the node's people for whoever only reads its accounts", async () => {
    const sidebar = await mount(meWith(["people.read"]));
    const node = sidebar.host.querySelector('[data-slot="sidebar-footer"] a[href="/node/people"]');
    expect(node?.textContent?.trim()).toBe("Node");
    await sidebar.unmount();
  });

  it("links the node's roles for whoever only gives access to the node", async () => {
    const sidebar = await mount(meWith(["members.read", "node.access"]));
    const node = sidebar.host.querySelector('[data-slot="sidebar-footer"] a[href="/node/roles"]');
    expect(node?.textContent?.trim()).toBe("Node");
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
    const sidebar = await mount(meWith([]), ["unit.create", "project.update"], true, [project]);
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
    const sidebar = await mount(meWith(NODE_ADMIN), ["share.list"], false, [project]);
    await until(() => expect(sidebar.host.querySelector('a[href="/node/system"]')).not.toBeNull());
    await until(() =>
      expect(sidebar.host.querySelector("[data-sidebar-project] a")).not.toBeNull(),
    );

    const frame = sidebar.host.querySelector('[data-slot="sidebar"]');
    expect(frame?.getAttribute("data-collapsible")).toBe("icon");

    const projectLink = sidebar.host.querySelector("[data-sidebar-project] a");
    if (projectLink === null) throw new Error("project link missing");
    expect(spoken(projectLink)).toBe("mail");
    expect(sidebar.trigger("header")?.getAttribute("aria-label")).toContain("xpdustry");
    expect(sidebar.trigger("footer")?.getAttribute("aria-label")).toContain("phinner");
    await sidebar.unmount();
  });
});
