import { BuiltInRoles, Permissions } from "@alloco/contract/pure";
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { keys } from "../api/keys.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { navigate, paths } from "../navigation/router.ts";
import { json, press, rooted, typed, unmountRoots, until } from "../test/dom.ts";
import { ADA as ME } from "../test/fixtures.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { FLOOR_NOTE } from "./PermissionOutline.tsx";
import { NODE_HOME } from "./roles.ts";
import { RolesTab } from "./RolesTab.tsx";

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5a";
const DEPLOYER_ID = "rol_01kbx6z1yq8wqz3y3m2v9n4t5r";
const MADE_ID = "rol_01kbx6z1yq8wqz3y3m2v9n4t5s";

type Role = Schemas["Role"];
type Decision = Schemas["CapabilityDecision"];
type Check = Schemas["Check"];

const BUILT_IN: ReadonlyArray<Role> = BuiltInRoles.TENANT_ROLES.map((role) => ({
  id: role.id,
  organisationId: ORG,
  name: role.name,
  builtIn: true,
  revision: 1,
  holders: 0,
  permissions: [...role.permissions],
}));

const DEPLOYER: Role = {
  id: DEPLOYER_ID,
  organisationId: ORG,
  name: "Deployer",
  builtIn: false,
  revision: 3,
  holders: 0,
  permissions: ["console.read", "files.read"],
};

const PROJECT = "prj_01kbx6z1yq8wqz3y3m2v9n4t5p";

const NODE_ROLES: ReadonlyArray<Role> = BuiltInRoles.NODE_ROLES.map((role) => ({
  id: role.id,
  organisationId: null,
  name: role.name,
  builtIn: true,
  revision: 1,
  holders: 0,
  permissions: [...role.permissions],
}));

const ALLOW: Decision = { status: "allow", reason: null, missing: [], extendUrl: null };

/** The checks' answers, those of a role's permissions after `held`, unless `failing`. */
const checksOf = async (
  request: Request,
  decide: (check: Check) => Decision,
  state: { readonly held: Promise<void>; readonly failing: boolean },
) => {
  const body: { readonly checks: ReadonlyArray<Check> } = await request.json();
  if (body.checks.some((check) => check.targets.permissions !== undefined)) {
    await state.held;
    if (state.failing) return json({ title: "Service unavailable", status: 503 }, 503);
  }
  return json({ cursor: "c1", decisions: body.checks.map(decide) });
};

/**
 * A node holding the organisation's roles: it answers checks with `decide`, records what is sent,
 * and keeps what it is told, as the real one does. The checks of what a role's permissions may be
 * wait for `state.held`, or fail while `state.failing`.
 */
const node = (decide: (check: Check) => Decision = () => ALLOW) => {
  const sent: Array<Record<string, unknown>> = [];
  const state: {
    roles: ReadonlyArray<Role>;
    nodeRoles: ReadonlyArray<Role>;
    memberships: ReadonlyArray<Schemas["Membership"]>;
    sent: typeof sent;
    made: Array<Record<string, unknown>>;
    held: Promise<void>;
    failing: boolean;
    forbidPatch: boolean;
  } = {
    roles: [...BUILT_IN, DEPLOYER],
    nodeRoles: [...NODE_ROLES, ...BUILT_IN],
    memberships: [],
    sent,
    made: [],
    held: Promise.resolve(),
    failing: false,
    forbidPatch: false,
  };
  vi.stubGlobal("fetch", async (request: Request) => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/v1/checks") return checksOf(request, decide, state);
    if (path === `/v1/orgs/${ORG}/roles` && request.method === "GET") {
      return json({ cursor: "c1", roles: state.roles });
    }
    if (path === "/v1/node/roles" && request.method === "GET") {
      return json({ cursor: "c1", roles: state.nodeRoles });
    }
    if (path === "/v1/memberships") {
      return json({ cursor: "c1", memberships: state.memberships, roles: [], places: [] });
    }
    if (path === `/v1/orgs/${ORG}/projects`) {
      return json({
        cursor: "c1",
        projects: [{ id: PROJECT, organisationId: ORG, name: "games" }],
      });
    }
    if (path === "/v1/orgs")
      return json({ cursor: "c1", organisations: [{ id: ORG, name: "xpdustry" }] });
    if (path === `/v1/orgs/${ORG}/roles` && request.method === "POST") {
      const body: { readonly name: string; readonly permissions: Role["permissions"] } =
        await request.json();
      state.made.push(body);
      const made: Role = { ...DEPLOYER, id: MADE_ID, revision: 1, ...body };
      state.roles = [...state.roles, made];
      return json(made, 201);
    }
    const patch = path.match(/^\/v1\/orgs\/[^/]+\/roles\/([^/]+)$/u);
    if (patch !== null && request.method === "DELETE") {
      state.roles = state.roles.filter((each) => each.id !== patch[1]);
      return new Response(null, { status: 204 });
    }
    if (patch !== null && request.method === "PATCH") {
      const body: Record<string, unknown> = await request.json();
      state.sent.push({ role: patch[1], ...body });
      const role = state.roles.find((each) => each.id === patch[1]);
      if (role === undefined) return json({ title: "Not found", status: 404 }, 404);
      if (state.forbidPatch) {
        return json(
          {
            type: "https://alloco.dev/problems/forbidden",
            title: "Forbidden",
            status: 403,
            detail: "Requires Run custom images and Git builds.",
            action: "role.update",
            missing: [],
          },
          403,
        );
      }
      if (body["revision"] !== role.revision) {
        return json(
          {
            type: "https://alloco.dev/problems/conflict",
            title: "Stale revision",
            status: 409,
            code: "stale_revision",
          },
          409,
        );
      }
      const saved: Role = {
        ...role,
        name: String(body["name"]),
        permissions: Array.isArray(body["permissions"]) ? body["permissions"] : role.permissions,
        revision: role.revision + 1,
      };
      state.roles = state.roles.map((each) => (each.id === saved.id ? saved : each));
      return json(saved);
    }
    return json({ title: "Service unavailable", status: 503 }, 503);
  });
  return state;
};

const sheet = () => document.body.querySelector<HTMLElement>("[role=dialog]");

const button = (name: string, within: ParentNode = document.body) =>
  [...within.querySelectorAll<HTMLButtonElement>("button")].find(
    (each) => each.textContent?.trim() === name,
  );

const row = (label: string) =>
  [...(sheet()?.querySelectorAll<HTMLElement>("[role=treeitem]") ?? [])].find(
    (each) => each.textContent?.startsWith(label) === true,
  );

/** What opens a role from its row: Edit for one of the place's own the viewer may change. */
const opener = (name: string) => `[aria-label="Edit ${name}"], [aria-label="Details of ${name}"]`;

/** A role's item in the list, found by the button that opens it. */
const item = (name: string) =>
  [...document.body.querySelectorAll<HTMLElement>("li")].find(
    (each) => each.querySelector(opener(name)) !== null,
  );

const disclosure = (name: string) =>
  item(name)?.querySelector<HTMLButtonElement>("button[aria-expanded]") ?? null;

/** What an unfolded role lists: each group by its label, each permission by its own. */
const listed = (name: string) => {
  const tree = item(name)?.querySelector(`[role=tree][aria-label="What ${name} gives"]`);
  const rows = [...(tree?.querySelectorAll<HTMLElement>("[role=treeitem]") ?? [])];
  return rows.map((each) =>
    each.getAttribute("aria-level") === "1"
      ? `# ${each.getAttribute("aria-label")?.split(",")[0]}`
      : (each.textContent ?? "").replace("Comes with any access here", " (floor)"),
  );
};

/** A membership of `person` holding `role` on `scope`. */
const membership = (person: string, role: string, scope: string): Schemas["Membership"] => ({
  id: `mem_${person}_${scope}`,
  person: { id: `per_${person}`, username: person, disabled: false },
  roleId: role,
  scope,
  createdAt: "2026-12-01T00:00:00.000Z",
});

/** The sheet's own count of what it gives, as its outline's footer says it. */
const tally = () => sheet()?.querySelector('[data-slot="tally"]')?.textContent;

/** The headings the list puts its roles under, without their counts. */
const headings = () =>
  [...document.body.querySelectorAll<HTMLElement>("section > h3")].map((each) =>
    each.textContent?.replace(/\d.*$/u, ""),
  );

/** The name field of the new-role sheet. */
const nameField = () => {
  const field = sheet()?.querySelector<HTMLInputElement>("input:not([aria-label])");
  if (field === null || field === undefined) throw new Error("no name field");
  return field;
};

/** How many roles there are, and how many of them the filter keeps, as read. */
const counted = () => document.querySelector('p[role="status"]')?.textContent;

/** What the list offers to find: the roles it still shows, by name. */
const shown = () =>
  [...document.body.querySelectorAll<HTMLElement>("ul > li")].map((each) =>
    each
      .querySelector("[aria-label^='Edit '], [aria-label^='Details of ']")
      ?.getAttribute("aria-label")
      ?.replace(/^(Edit|Details of) /u, ""),
  );

/** How many permissions an organisation's role can give at most, beyond what any access brings. */
const TOTAL = Permissions.PERMISSION_IDS.filter(
  (id) => !Permissions.NODE_ONLY.has(id) && !Permissions.FLOOR.includes(id),
).length;

/** How many the node's own roles can give, beyond what any access brings. */
const NODE_TOTAL = Permissions.PERMISSION_IDS.length - Permissions.FLOOR.length;

const mount = async (
  decide?: (check: Check) => Decision,
  home: string = ORG,
  onNode: Schemas["Me"]["node"] = [],
) => {
  const state = node(decide);
  const client = createQueryClient({ retryDelay: 0 });
  const host = document.body.appendChild(document.createElement("div"));
  await act(async () =>
    rooted(host).render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <MeContext value={{ ...ME, node: onNode }}>
            <RolesTab home={home} />
          </MeContext>
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  const openRole = async (name: string) => {
    await until(() => expect(host.querySelector(opener(name))).not.toBeNull());
    await press(host.querySelector(opener(name)));
    await until(() => expect(sheet()?.textContent).toContain(name));
  };
  /** Ticks a permission in the open sheet once the checks let it be. */
  const tick = async (label: string) => {
    const unfold = sheet()?.querySelector<HTMLButtonElement>('[aria-label="Unfold all"]');
    if (unfold !== null && unfold !== undefined) await act(async () => unfold.click());
    await until(() => expect(row(label)?.getAttribute("aria-disabled")).toBeNull());
    await act(async () => row(label)?.click());
  };
  const status = () => sheet()?.querySelector("[role=status]")?.textContent ?? "";
  /** Picks an entry of the open role's Actions menu. */
  const act_ = async (name: string, entry: string) => {
    await press(document.body.querySelector(`button[aria-label="Actions for ${name}"]`));
    const item = () =>
      [...document.body.querySelectorAll<HTMLElement>("[role=menuitem]")].find(
        (each) => each.textContent === entry,
      );
    await until(() => expect(item()).toBeDefined());
    await press(item());
  };
  /** Folds or unfolds a role from its row, keeping focus there as a keyboard would. */
  const fold = async (name: string) => {
    await until(() => expect(disclosure(name)).not.toBeNull());
    disclosure(name)?.focus();
    await press(disclosure(name));
  };
  const find = async (text: string) => {
    const input = host.querySelector<HTMLInputElement>(
      'input[aria-label="Find a role or permission"]',
    );
    if (input === null) throw new Error("no filter");
    await typed(input, text);
  };
  /** Opens a new role's sheet once roles may be made. */
  const startNew = async () => {
    // Still being checked, it is focusable yet does nothing: wait until roles may be made.
    await until(() => expect(button("New role")?.getAttribute("aria-disabled")).toBeNull());
    await press(button("New role"));
  };
  return { state, client, host, openRole, tick, status, act: act_, fold, find, startNew };
};

describe("RolesTab", () => {
  afterEach(async () => {
    await unmountRoots();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("lists every role folded, each with what it gives and who holds it", async () => {
    await mount();
    await until(() =>
      expect(shown()).toEqual(["Owner", "Host", "Maintainer", "Operator", "Viewer", "Deployer"]),
    );
    expect(document.body.querySelector("table")).toBeNull();
    expect(
      [...document.body.querySelectorAll("button[aria-expanded]")].map((each) =>
        each.getAttribute("aria-expanded"),
      ),
    ).toEqual(["false", "false", "false", "false", "false", "false"]);
    // Viewing console and files: what any access brings is the page's to say, and not counted.
    await until(() => expect(disclosure("Deployer")?.textContent).toContain("No members"));
    expect(disclosure("Deployer")?.textContent).toContain(`2 of ${TOTAL} permissions`);
    expect(document.body.textContent).not.toContain(FLOOR_NOTE);
  });

  it("unfolds a role onto what it holds and nothing else, and folds it back", async () => {
    const tab = await mount();
    await until(() => expect(disclosure("Deployer")).not.toBeNull());
    await until(() => expect(disclosure("Operator")).not.toBeNull());
    await tab.fold("Deployer");
    expect(disclosure("Deployer")?.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(disclosure("Deployer"));
    await until(() =>
      expect(listed("Deployer")).toEqual([
        "# Console",
        "View console and logs",
        "# Files and storage",
        "View and download files and backups",
      ]),
    );
    // Only the role unfolded shows what it holds.
    expect(listed("Operator")).toEqual([]);

    await tab.fold("Deployer");
    expect(disclosure("Deployer")?.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(disclosure("Deployer"));
    await until(() => expect(listed("Deployer")).toEqual([]));
  });

  it("keeps two roles open at once", async () => {
    const tab = await mount();
    await tab.fold("Deployer");
    await tab.fold("Viewer");
    await until(() => expect(listed("Viewer")).toContain("View settings and builds"));
    expect(listed("Deployer")).toContain("View and download files and backups");
    expect(listed("Viewer")).not.toContain("Edit settings");
  });

  it("finds the roles that hold a permission, unfolded on what matches, and puts them back after", async () => {
    const tab = await mount();
    await tab.fold("Viewer");
    await tab.find("restart");
    await until(() => expect(shown()).toEqual(["Owner", "Host", "Maintainer", "Operator"]));
    expect(counted()).toBe("4 of 6 roles");
    for (const name of ["Owner", "Host", "Maintainer", "Operator"]) {
      expect(disclosure(name)?.getAttribute("aria-expanded")).toBe("true");
      expect(listed(name).slice(0, 2)).toEqual([
        "# Power",
        "Start, stop, restart and resolve alerts",
      ]);
    }
    // Restoring backups says it takes restarting servers: it is found by that too.
    expect(listed("Host").slice(2)).toEqual([
      "# Files and storage",
      "View and download files and backups",
      expect.stringContaining("takes “Start, stop, restart and resolve alerts” on each."),
    ]);
    expect(listed("Operator")).toHaveLength(2);
    // Folded by hand while found, it stays folded until the filter changes.
    await tab.fold("Host");
    expect(disclosure("Host")?.getAttribute("aria-expanded")).toBe("false");

    await tab.find("");
    await until(() => expect(shown()).toHaveLength(6));
    expect(counted()).toBe("6 roles");
    expect(disclosure("Operator")?.getAttribute("aria-expanded")).toBe("false");
    expect(disclosure("Host")?.getAttribute("aria-expanded")).toBe("false");
    expect(disclosure("Viewer")?.getAttribute("aria-expanded")).toBe("true");
    expect(listed("Viewer")).toContain("View settings and builds");
  });

  it("finds a role by its name, and leaves it as it was", async () => {
    const tab = await mount();
    await tab.fold("Deployer");
    await tab.find("DEPLOYER");
    await until(() => expect(shown()).toEqual(["Deployer"]));
    expect(disclosure("Deployer")?.getAttribute("aria-expanded")).toBe("true");
    expect(listed("Deployer")).toContain("View console and logs");
    expect(listed("Deployer")).toContain("View and download files and backups");

    // Viewer is found by its name and stays folded; the rest by what they hold, unfolded.
    await tab.find("view");
    await until(() => expect(shown()).toHaveLength(6));
    expect(disclosure("Viewer")?.getAttribute("aria-expanded")).toBe("false");
    expect(disclosure("Operator")?.getAttribute("aria-expanded")).toBe("true");
    expect(listed("Operator")).not.toContain("Send console commands");
  });

  it("says when no role or permission matches", async () => {
    const tab = await mount();
    await until(() => expect(shown()).toHaveLength(6));
    await tab.find("quantum");
    await until(() =>
      expect(tab.host.textContent).toContain("No role or permission matches “quantum”"),
    );
    expect(document.body.querySelector('ul[aria-label="Roles"]')).toBeNull();
  });

  it("opens a role from its row, apart from unfolding it", async () => {
    const tab = await mount();
    await tab.openRole("Viewer");
    expect(sheet()?.querySelector("h2")?.textContent).toBe("Viewer");
    expect(disclosure("Viewer")?.getAttribute("aria-expanded")).toBe("false");
  });

  it("duplicates a role as a draft of what it saved, made only by Create role", async () => {
    const tab = await mount();
    await tab.openRole("Deployer");
    await tab.tick("Send console commands");
    expect(tab.status()).toBe("1 to add");

    await tab.act("Deployer", "Duplicate");
    // The copy starts from the role as saved, so the draft is let go: that is asked first.
    await press(
      await vi.waitFor(() => button("Discard changes") ?? Promise.reject(new Error("no"))),
    );
    await until(() => expect(sheet()?.querySelector("h2")?.textContent).toBe("Duplicate Deployer"));
    expect(nameField().value).toBe("Deployer copy");
    expect(row("Send console commands")?.getAttribute("aria-checked")).toBe("false");
    expect(row("View and download files and backups")?.getAttribute("aria-checked")).toBe("true");
    expect(tab.state.made).toEqual([]);

    await typed(nameField(), "Builder");
    await tab.tick("Start, stop, restart and resolve alerts");
    await press(button("Create role"));
    await until(() => expect(sheet()).toBeNull());
    expect(tab.state.made).toEqual([
      { name: "Builder", permissions: ["console.read", "power.control", "files.read"] },
    ]);
    expect(tab.state.sent).toEqual([]);
  });

  it("keeps a draft when someone else only renames the role, and saves it under the new name", async () => {
    const tab = await mount();
    await tab.openRole("Deployer");
    await tab.tick("Send console commands");
    const renamed = { ...DEPLOYER, name: "Shipper", revision: 4 };
    tab.state.roles = [...BUILT_IN, renamed];
    await act(async () =>
      tab.client.setQueryData(keys.roles(ORG), { cursor: "c2", roles: tab.state.roles }),
    );
    await until(() => expect(sheet()?.querySelector("h2")?.textContent).toBe("Shipper"));
    expect(tab.status()).toBe("1 to add");
    await press(button("Save changes"));
    await until(() => expect(tab.state.sent).toHaveLength(1));
    expect(tab.state.sent[0]).toMatchObject({ name: "Shipper", revision: 4 });
  });

  it("keeps a role deleted by someone else in view, saying its changes cannot be saved", async () => {
    const tab = await mount();
    await tab.openRole("Deployer");
    await tab.tick("Send console commands");
    tab.state.roles = [...BUILT_IN];
    await act(async () =>
      tab.client.setQueryData(keys.roles(ORG), { cursor: "c2", roles: tab.state.roles }),
    );
    await until(() => expect(sheet()?.textContent).toContain("Someone else deleted this role."));
    expect(sheet()?.querySelector("h2")?.textContent).toBe("Deployer");
    expect(button("Save changes")).toBeUndefined();
    expect(document.body.querySelector('[aria-label="Actions for Deployer"]')).toBeNull();
  });

  it("shows a role deleted by someone else as it last was, a rename included", async () => {
    const tab = await mount();
    await tab.openRole("Deployer");
    const listed = async (roles: ReadonlyArray<Role>) => {
      tab.state.roles = [...roles];
      await act(async () =>
        tab.client.setQueryData(keys.roles(ORG), { cursor: "c2", roles: tab.state.roles }),
      );
    };
    await listed([
      ...BUILT_IN,
      {
        ...DEPLOYER,
        name: "Shipper",
        revision: 4,
        permissions: [...DEPLOYER.permissions, "files.write"],
      },
    ]);
    await until(() => expect(sheet()?.querySelector("h2")?.textContent).toBe("Shipper"));
    await listed(BUILT_IN);
    await until(() => expect(sheet()?.textContent).toContain("Someone else deleted this role."));
    expect(sheet()?.querySelector("h2")?.textContent).toBe("Shipper");
    // What it gave by then, editing files with the rest.
    expect(
      sheet()
        ?.querySelector('[role=treeitem][aria-label^="Files and storage,"]')
        ?.getAttribute("aria-label"),
    ).toMatch(/^Files and storage, 2 of/u);
  });

  it("closes a role deleted from its own sheet", async () => {
    const tab = await mount();
    await tab.openRole("Deployer");
    await tab.act("Deployer", "Delete");
    await press(await vi.waitFor(() => button("Delete role") ?? Promise.reject(new Error("no"))));
    await until(() => expect(document.body.querySelector("[role=dialog]")).toBeNull());
    expect(document.body.textContent).not.toContain("Someone else deleted this role.");
  });

  it("never saves over someone else's change: it loads theirs and keeps the draft on top", async () => {
    const tab = await mount();
    await tab.openRole("Deployer");
    await tab.tick("Send console commands");
    const theirs: Role = {
      ...DEPLOYER,
      revision: 4,
      permissions: [...DEPLOYER.permissions, "files.write"],
    };
    tab.state.roles = [...BUILT_IN, theirs];
    await act(async () =>
      tab.client.setQueryData(keys.roles(ORG), { cursor: "c2", roles: tab.state.roles }),
    );
    await until(() =>
      expect(sheet()?.textContent).toContain("Someone else changed this role since you opened it."),
    );
    expect(sheet()?.textContent).not.toContain("Saving replaces their change.");
    expect(button("Save changes")?.disabled).toBe(true);

    await press(button("Load their change"));
    expect(row("Edit files and create backups")?.getAttribute("aria-checked")).toBe("true");
    expect(row("Send console commands")?.getAttribute("aria-checked")).toBe("true");
    expect(tab.status()).toBe("1 to add");
    await press(button("Save changes"));
    await until(() => expect(tab.state.sent).toHaveLength(1));
    expect(tab.state.sent[0]).toMatchObject({
      permissions: ["console.read", "console.send", "files.read", "files.write"],
      revision: 4,
    });
  });

  it("offers both ways out of a draft back where it started once the role moved, and ends on the role", async () => {
    const tab = await mount();
    const saved = async (role: Role) => {
      tab.state.roles = [...BUILT_IN, role];
      await act(async () =>
        tab.client.setQueryData(keys.roles(ORG), { cursor: "c2", roles: tab.state.roles }),
      );
    };
    const moved = "Someone else changed this role since you opened it.";
    const files = () => row("Edit files and create backups")?.getAttribute("aria-checked");
    await tab.openRole("Deployer");
    // Undone after someone else changed it: the draft is held, and both ways out stay open.
    await tab.tick("Send console commands");
    await saved({
      ...DEPLOYER,
      revision: 5,
      permissions: [...DEPLOYER.permissions, "files.write", "power.control"],
    });
    await until(() => expect(sheet()?.textContent).toContain(moved));
    await tab.tick("Send console commands");
    expect(sheet()?.textContent).toContain(moved);
    expect(button("Discard")?.disabled).toBe(false);
    await press(button("Discard"));
    await until(() =>
      expect(row("Start, stop, restart and resolve alerts")?.getAttribute("aria-checked")).toBe(
        "true",
      ),
    );
    expect(sheet()?.textContent).not.toContain(moved);
    expect(tab.status()).toBe("No changes");

    await tab.tick("Send console commands");
    await tab.tick("Send console commands");
    await saved({
      ...DEPLOYER,
      revision: 6,
      permissions: [...DEPLOYER.permissions, "files.write"],
    });
    await until(() =>
      expect(row("Start, stop, restart and resolve alerts")?.getAttribute("aria-checked")).toBe(
        "false",
      ),
    );
    await tab.tick("Send console commands");
    await saved({
      ...DEPLOYER,
      revision: 7,
      permissions: [...DEPLOYER.permissions, "files.write", "power.control"],
    });
    await until(() => expect(sheet()?.textContent).toContain(moved));
    await tab.tick("Send console commands");
    await press(button("Load their change"));
    expect(sheet()?.textContent).not.toContain(moved);
    expect(row("Start, stop, restart and resolve alerts")?.getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(tab.status()).toBe("No changes");
    await saved({
      ...DEPLOYER,
      revision: 8,
      permissions: [...DEPLOYER.permissions],
    });
    await until(() => expect(files()).toBe("false"));
    expect(sheet()?.textContent).not.toContain(moved);
  });

  it("follows the role again once a draft is back where it started", async () => {
    const tab = await mount();
    const saved = async (role: Role) => {
      tab.state.roles = [...BUILT_IN, role];
      await act(async () =>
        tab.client.setQueryData(keys.roles(ORG), { cursor: "c2", roles: tab.state.roles }),
      );
    };
    const moved = "Someone else changed this role since you opened it.";
    await tab.openRole("Deployer");
    await tab.tick("Send console commands");
    await tab.tick("Send console commands");
    expect(tab.status()).toBe("No changes");
    await saved({
      ...DEPLOYER,
      revision: 4,
      permissions: [...DEPLOYER.permissions, "files.write"],
    });
    await until(() =>
      expect(row("Edit files and create backups")?.getAttribute("aria-checked")).toBe("true"),
    );
    expect(sheet()?.textContent).not.toContain(moved);

    // Someone else makes the same change; once loaded, the draft is theirs and nothing is left.
    await tab.tick("Send console commands");
    await saved({
      ...DEPLOYER,
      revision: 5,
      permissions: ["console.read", "console.send", "files.read", "files.write"],
    });
    await until(() => expect(sheet()?.textContent).toContain(moved));
    await press(button("Load their change"));
    expect(tab.status()).toBe("No changes");
    await saved({
      ...DEPLOYER,
      revision: 6,
      permissions: ["console.read", "console.send", "power.control", "files.read", "files.write"],
    });
    await until(() =>
      expect(row("Start, stop, restart and resolve alerts")?.getAttribute("aria-checked")).toBe(
        "true",
      ),
    );
    expect(sheet()?.textContent).not.toContain(moved);
    expect(tab.status()).toBe("No changes");
  });

  it("reads the role and what may be added again once a save is refused as stale", async () => {
    let asked = 0;
    const tab = await mount((check) => {
      if (check.targets.permissions !== undefined) asked += 1;
      return ALLOW;
    });
    await tab.openRole("Deployer");
    await tab.tick("Send console commands");
    // Someone else's change, which nothing has told this page of yet.
    tab.state.roles = [...BUILT_IN, { ...DEPLOYER, revision: 4, permissions: ["files.read"] }];
    await until(() => expect(button("Save changes")?.disabled).toBe(false));
    const before = asked;
    await press(button("Save changes"));
    await until(() => expect(tab.state.sent).toHaveLength(1));
    await until(() => expect(sheet()?.textContent).toContain("Someone else changed this role"));
    expect(asked).toBeGreaterThan(before);
    expect(row("Send console commands")?.getAttribute("aria-checked")).toBe("true");
  });

  it("shows someone else's change on Discard, and saves the next edit on it", async () => {
    const tab = await mount();
    await tab.openRole("Deployer");
    await tab.tick("Send console commands");
    const theirs: Role = { ...DEPLOYER, revision: 4, permissions: ["files.read"] };
    tab.state.roles = [...BUILT_IN, theirs];
    await act(async () =>
      tab.client.setQueryData(keys.roles(ORG), { cursor: "c2", roles: tab.state.roles }),
    );
    await until(() => expect(button("Discard")?.disabled).toBe(false));
    await press(button("Discard"));
    expect(row("View console and logs")?.getAttribute("aria-checked")).toBe("false");
    await tab.tick("Start, stop, restart and resolve alerts");
    await press(button("Save changes"));
    await until(() => expect(tab.state.sent).toHaveLength(1));
    expect(tab.state.sent[0]).toMatchObject({
      permissions: ["power.control", "files.read"],
      revision: 4,
    });
  });

  it("asks before a close or a move away throws an unsaved draft away, and closes at once without one", async () => {
    const tab = await mount();
    const asked = () => document.body.querySelector("[role=alertdialog]")?.textContent ?? "";
    const escape = () =>
      act(async () => {
        (document.activeElement ?? document.body).dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
    await tab.openRole("Deployer");
    await escape();
    await until(() => expect(sheet()).toBeNull());

    await tab.openRole("Deployer");
    await tab.tick("Send console commands");
    await escape();
    await until(() => expect(asked()).toContain("Discard unsaved changes?"));
    await press(button("Keep editing"));
    expect(sheet()?.querySelector("h2")?.textContent).toBe("Deployer");
    expect(tab.status()).toBe("1 to add");

    await press(document.body.querySelector('[data-slot="sheet-close"]'));
    await until(() => expect(asked()).toContain("Discard unsaved changes?"));
    await press(button("Keep editing"));

    const before = location.pathname;
    await act(async () => navigate(paths.node("people")));
    await until(() => expect(asked()).toContain("Discard unsaved changes?"));
    expect(location.pathname).toBe(before);
    await press(button("Keep editing"));
    expect(tab.status()).toBe("1 to add");

    await escape();
    await press(
      await vi.waitFor(() => button("Discard changes") ?? Promise.reject(new Error("no"))),
    );
    await until(() => expect(sheet()).toBeNull());
    expect(tab.state.sent).toEqual([]);
  });

  it("marks the tick the editor may no longer give once the role is held elsewhere, and only that one", async () => {
    // Bob gives the role on the project, where Alice lacks sending console commands, and adds
    // editing files to it.
    let heldThere = false;
    const tab = await mount((check) =>
      heldThere && check.targets.permissions?.includes("console.send") === true
        ? {
            status: "deny",
            reason: "Missing rights.",
            missing: [
              { kind: "permission", permission: "console.send", scope: `project:${PROJECT}` },
            ],
            extendUrl: null,
          }
        : ALLOW,
    );
    await tab.openRole("Deployer");
    await tab.tick("Send console commands");
    heldThere = true;
    tab.state.roles = [
      ...BUILT_IN,
      {
        ...DEPLOYER,
        revision: 4,
        holders: 1,
        permissions: ["console.read", "files.read", "files.write"],
      },
    ];
    await act(async () => {
      tab.client.setQueryData(keys.roles(ORG), { cursor: "c2", roles: tab.state.roles });
      await tab.client.invalidateQueries({ queryKey: keys.checks });
    });
    await press(
      await vi.waitFor(() => button("Load their change") ?? Promise.reject(new Error("no"))),
    );
    const send = () => row("Send console commands");
    await until(() => expect(send()?.textContent).toContain("Not yours to give"));
    expect(send()?.getAttribute("aria-checked")).toBe("true");
    expect(send()?.getAttribute("aria-disabled")).toBeNull();
    // Every other row is judged on its own, and stays free.
    expect(
      row("Start, stop, restart and resolve alerts")?.getAttribute("aria-disabled"),
    ).toBeNull();
    expect(row("Start, stop, restart and resolve alerts")?.textContent).not.toContain(
      "Not yours to give",
    );
    expect(sheet()?.textContent).toContain(
      "You can't add “Send console commands” where this role is held, so untick it to save.",
    );
    expect(button("Save changes")?.disabled).toBe(true);

    await act(async () => send()?.click());
    expect(send()?.getAttribute("aria-checked")).toBe("false");
    expect(send()?.getAttribute("aria-disabled")).toBe("true");
    expect(sheet()?.textContent).not.toContain("You can't add");
    await tab.tick("Start, stop, restart and resolve alerts");
    expect(button("Save changes")?.disabled).toBe(false);
  });

  it("says once, by the place's name, why rows are locked, and keeps each row's reason short", async () => {
    // The editor holds settings on the organisation but not on the project the role is held on.
    const tab = await mount((check) =>
      check.targets.permissions?.includes("settings.write") === true
        ? {
            status: "deny",
            reason: "Missing rights.",
            missing: [
              { kind: "permission", permission: "settings.write", scope: `project:${PROJECT}` },
            ],
            extendUrl: null,
          }
        : ALLOW,
    );
    await tab.openRole("Deployer");
    await act(async () =>
      sheet()?.querySelector<HTMLButtonElement>('[aria-label="Unfold all"]')?.click(),
    );
    await until(() => expect(row("Edit settings")?.getAttribute("aria-disabled")).toBe("true"));
    const text = sheet()?.textContent ?? "";
    expect(text).not.toContain(PROJECT);
    expect(text).not.toContain("Missing");
    expect(row("Edit settings")?.textContent).toContain("Not yours to give");
    await until(() => expect(sheet()?.textContent).toContain("games"));
    expect(sheet()?.textContent).toContain(
      "You can only add what you hold yourself where this role is held.",
    );
    expect(sheet()?.textContent?.split("games")).toHaveLength(2);
  });

  it("waits to save while what a tick may be is still being checked", async () => {
    const tab = await mount();
    const checked = Promise.withResolvers<void>();
    tab.state.held = checked.promise;
    await tab.openRole("Deployer");
    await until(() =>
      expect(row("View and download files and backups")?.getAttribute("aria-disabled")).toBeNull(),
    );
    await act(async () => row("View and download files and backups")?.click());
    expect(tab.status()).toBe("1 to take away");
    // Whether "View console and logs" may stay is not known yet: the node could refuse it.
    expect(button("Save changes")?.disabled).toBe(true);
    await act(async () => checked.resolve());
    await until(() => expect(button("Save changes")?.disabled).toBe(false));
  });

  it("says when what a tick may be could not be checked, and waits to save until it is", async () => {
    const tab = await mount();
    tab.state.failing = true;
    await tab.openRole("Deployer");
    await until(() => expect(sheet()?.textContent).toContain("Couldn't check what you can add"));
    await act(async () => row("View and download files and backups")?.click());
    expect(tab.status()).toBe("1 to take away");
    expect(button("Save changes")?.disabled).toBe(true);
    tab.state.failing = false;
    await press(button("Try again", sheet() ?? document.body));
    await until(() => expect(button("Save changes")?.disabled).toBe(false));
    expect(sheet()?.textContent).not.toContain("Couldn't check what you can add");
  });

  it("starts a new role on nothing: no half-ticked group, and what any access brings said once", async () => {
    const tab = await mount();
    await tab.startNew();
    await until(() => expect(sheet()?.querySelector("h2")?.textContent).toBe("New role"));
    expect(tally()).toBe(`0 of ${TOTAL} permissions`);
    expect(sheet()?.querySelector('[aria-checked="mixed"]')).toBeNull();
    await act(async () =>
      sheet()?.querySelector<HTMLButtonElement>('[aria-label="Unfold all"]')?.click(),
    );
    expect(row("View status, usage and addresses")).toBeUndefined();
    expect(sheet()?.textContent?.split(FLOOR_NOTE)).toHaveLength(2);
    expect(tab.state.made).toEqual([]);
  });

  it("leaves out of an unfolded role a group that holds only what any access brings", async () => {
    const tab = await mount();
    await tab.fold("Viewer");
    await until(() => expect(listed("Viewer")).toContain("# Settings"));
    expect(listed("Viewer")).not.toContain("# Power");
    expect(listed("Viewer").join()).not.toContain("View status, usage and addresses");
  });

  it("undoes on untick what a tick brought, which its own group shows", async () => {
    const tab = await mount();
    await tab.startNew();
    const restore = "Restore, delete and schedule backups";
    const files = () => row("View and download files and backups")?.getAttribute("aria-checked");
    await tab.tick(restore);
    expect(row(restore)?.textContent).not.toContain("Also gives");
    expect(files()).toBe("true");
    await tab.tick(restore);
    expect(files()).toBe("false");
    expect(tally()).toBe(`0 of ${TOTAL} permissions`);

    // Unticking what a tick needs still unticks the tick.
    await tab.tick(restore);
    await tab.tick("View and download files and backups");
    expect(row(restore)?.getAttribute("aria-checked")).toBe("false");
  });

  it("undoes on untick all that running commands brought, and says what it is from other groups", async () => {
    const tab = await mount();
    await tab.startNew();
    const exec = "Run commands in the container";
    const four = ["Send console commands", "Edit files", "Edit settings", "Reveal and edit"];
    const ticks = () => four.map((label) => row(label)?.getAttribute("aria-checked"));
    await tab.tick(exec);
    expect(row(exec)?.textContent).toContain(
      "Also gives “View and download files and backups”, “Edit files and create backups”, “View settings and builds”, “Edit settings” and “Reveal and edit stored secrets”. Can expose secrets. Reveals secret values.",
    );
    expect(ticks()).toEqual(["true", "true", "true", "true"]);
    await tab.tick(exec);
    expect(ticks()).toEqual(["false", "false", "false", "false"]);
    expect(tally()).toBe(`0 of ${TOTAL} permissions`);
  });

  it("keeps on untick what the role held when it opened, though the tick would bring it", async () => {
    const tab = await mount();
    await tab.openRole("Deployer");
    const restore = "Restore, delete and schedule backups";
    await tab.tick(restore);
    expect(tab.status()).toBe("1 to add");
    await tab.tick(restore);
    expect(row("View and download files and backups")?.getAttribute("aria-checked")).toBe("true");
    expect(tab.status()).toBe("No changes");

    // Unticked first, it is no longer chosen: a tick that brings it back takes it away again.
    await tab.tick("View and download files and backups");
    await tab.tick(restore);
    expect(tab.status()).toBe("1 to add");
    await tab.tick(restore);
    expect(row("View and download files and backups")?.getAttribute("aria-checked")).toBe("false");
    expect(tab.status()).toBe("1 to take away");
  });

  it("makes a new role only on Create role, and asks before closing a draft that holds anything", async () => {
    const tab = await mount();
    const escape = () =>
      act(async () => {
        (document.activeElement ?? document.body).dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
    const asked = () => document.body.querySelector("[role=alertdialog]")?.textContent ?? "";
    await tab.startNew();
    await until(() => expect(sheet()?.querySelector("h2")?.textContent).toBe("New role"));
    expect(button("Create role")?.disabled).toBe(true);
    await escape();
    await until(() => expect(sheet()).toBeNull());
    expect(asked()).toBe("");

    await tab.startNew();
    await until(() => expect(sheet()).not.toBeNull());
    await typed(nameField(), "Moderator");
    await escape();
    await until(() => expect(asked()).toContain("Discard unsaved changes?"));
    expect(asked()).toContain("Moderator has not been created.");
    await press(button("Keep editing"));
    await tab.tick("Send console commands");
    expect(tab.state.made).toEqual([]);
    await press(button("Create role"));
    await until(() => expect(sheet()).toBeNull());
    expect(tab.state.made).toEqual([
      { name: "Moderator", permissions: ["console.read", "console.send"] },
    ]);
    expect(asked()).toBe("");
  });

  it("offers to edit a role the viewer may change, and its details otherwise", async () => {
    await mount((check) =>
      check.action === "role.update" && check.targets.role === DEPLOYER_ID
        ? { status: "deny", reason: "Not yours.", missing: [], extendUrl: null }
        : ALLOW,
    );
    await until(() =>
      expect(shown()).toEqual(["Owner", "Host", "Maintainer", "Operator", "Viewer", "Deployer"]),
    );
    expect(document.body.querySelector('[aria-label="Details of Owner"]')?.textContent).toBe(
      "Details",
    );
    await until(() =>
      expect(document.body.querySelector('[aria-label="Details of Deployer"]')).not.toBeNull(),
    );
    expect(document.body.textContent).not.toContain("Unfold a role");
  });

  it("offers to edit a role of the place's own the viewer may change", async () => {
    await mount();
    await until(() =>
      expect(document.body.querySelector('[aria-label="Edit Deployer"]')?.textContent).toBe("Edit"),
    );
    expect(document.body.querySelector('[aria-label="Edit Owner"]')).toBeNull();
  });

  it("lists the node's roles and the organisations' under their own headings, each counted on its own catalog", async () => {
    const tab = await mount(undefined, NODE_HOME);
    await until(() => expect(headings()).toEqual(["Node roles", "Organisation roles"]));
    expect(document.body.textContent).toContain(
      "Given on the node, these apply in every organisation. They give no control of the node itself.",
    );
    expect(disclosure("Node Admin")?.textContent).toContain(
      `${NODE_TOTAL} of ${NODE_TOTAL} permissions`,
    );
    expect(disclosure("Owner")?.textContent).toContain(`${TOTAL} of ${TOTAL} permissions`);

    await tab.find("node viewer");
    await until(() => expect(shown()).toEqual(["Node Viewer"]));
    expect(headings()).toEqual(["Node roles"]);
    expect(counted()).toBe("1 of 8 roles");
    await tab.find("owner");
    await until(() => expect(shown()).toEqual(["Owner"]));
    expect(headings()).toEqual(["Organisation roles"]);
  });

  it("counts on the node only who holds a role there, as the role's holders do", async () => {
    const tab = await mount(undefined, NODE_HOME);
    const viewer = BuiltInRoles.NODE_VIEWER_ROLE_ID;
    tab.state.nodeRoles = tab.state.nodeRoles.map((role) =>
      role.id === viewer ? { ...role, holders: 2 } : role,
    );
    tab.state.memberships = [
      membership("ada", viewer, NODE_HOME),
      membership("bob", viewer, NODE_HOME),
      membership("ada", BuiltInRoles.OPERATOR_ROLE_ID, `org:${ORG}`),
      membership("bob", BuiltInRoles.OPERATOR_ROLE_ID, `project:${PROJECT}`),
    ];
    await act(async () => tab.client.invalidateQueries());
    await until(() => expect(disclosure("Node Viewer")?.textContent).toContain("2 members"));
    expect(disclosure("Operator")?.textContent).toContain("No members");
    await tab.openRole("Operator");
    expect(sheet()?.textContent).toContain("No holders");
  });

  it("leads from a node role to its people, whom whoever reads the roles may open", async () => {
    const viewer = BuiltInRoles.NODE_VIEWER_ROLE_ID;
    const tab = await mount(undefined, NODE_HOME, ["members.read"]);
    tab.state.nodeRoles = tab.state.nodeRoles.map((role) =>
      role.id === viewer ? { ...role, holders: 1 } : role,
    );
    tab.state.memberships = [membership("ada", viewer, NODE_HOME)];
    await act(async () => tab.client.invalidateQueries());
    await until(() => expect(disclosure("Node Viewer")?.textContent).toContain("1 member"));
    await tab.openRole("Node Viewer");
    expect(sheet()?.textContent).toContain("1member");
    expect(sheet()?.querySelector("a")?.getAttribute("href")).toBe("/node/people");
  });

  it("says on the node that reading members is reading every account", async () => {
    const tab = await mount(undefined, NODE_HOME, ["members.read"]);
    await tab.fold("Viewer");
    await until(() =>
      expect(listed("Viewer")).toContain("View accounts, members, roles and invites"),
    );
    await tab.find("accounts");
    await until(() => expect(shown()).toContain("Viewer"));
  });

  it("counts people, not their memberships, and never fewer tokens and invites than none", async () => {
    const tab = await mount();
    tab.state.roles = [...BUILT_IN, { ...DEPLOYER, holders: 2 }];
    tab.state.memberships = [
      membership("ada", DEPLOYER_ID, `org:${ORG}`),
      membership("ada", DEPLOYER_ID, `project:${PROJECT}`),
      membership("bob", DEPLOYER_ID, `project:${PROJECT}`),
    ];
    await act(async () => tab.client.invalidateQueries());
    await until(() => expect(disclosure("Deployer")?.textContent).toContain("2 members"));
    await tab.openRole("Deployer");
    expect(sheet()?.textContent).toContain("2members");
    expect(sheet()?.textContent).not.toContain("token");
  });

  it("checks again every tick whose check failed, not only the first", async () => {
    const tab = await mount();
    const wider: Role = {
      ...DEPLOYER,
      permissions: ["console.read", "files.read", "settings.read"],
    };
    tab.state.roles = [...BUILT_IN, wider];
    await act(async () =>
      tab.client.setQueryData(keys.roles(ORG), { cursor: "c2", roles: tab.state.roles }),
    );
    tab.state.failing = true;
    await tab.openRole("Deployer");
    await until(() => expect(sheet()?.textContent).toContain("Couldn't check what you can add"));
    await act(async () => row("View settings and builds")?.click());
    expect(tab.status()).toBe("1 to take away");
    tab.state.failing = false;
    await press(button("Try again", sheet() ?? document.body));
    await until(() => expect(button("Save changes")?.disabled).toBe(false));
    expect(sheet()?.textContent).not.toContain("Couldn't check what you can add");
  });

  it("refreshes the role and its checks when a concurrent edit turns a save into a 403 ceiling refusal", async () => {
    let customDenied = false;
    const tab = await mount((check) =>
      customDenied &&
      check.action === "role.update" &&
      check.targets.permissions?.includes("servers.custom") === true
        ? {
            status: "deny",
            reason: "Requires Run custom images and Git builds.",
            missing: [],
            extendUrl: null,
          }
        : ALLOW,
    );
    const withCustom: Role = {
      ...DEPLOYER,
      permissions: ["console.read", "servers.custom"],
    };
    tab.state.roles = [...BUILT_IN, withCustom];
    await act(async () =>
      tab.client.setQueryData(keys.roles(ORG), { cursor: "c2", roles: tab.state.roles }),
    );
    await tab.openRole("Deployer");
    await tab.tick("View settings and builds");
    // Another admin removed servers.custom before the editor saved, so the ceiling runs before
    // the revision check and refuses with 403 instead of 409 stale_revision.
    customDenied = true;
    tab.state.forbidPatch = true;
    tab.state.roles = [
      ...BUILT_IN,
      { ...withCustom, permissions: ["console.read"], revision: withCustom.revision + 1 },
    ];
    await press(button("Save changes", sheet() ?? document.body));
    await until(() => expect(sheet()?.textContent).toContain("Someone else changed this role"));
    expect(button("Load their change", sheet() ?? document.body)).not.toBeUndefined();
  });
});
