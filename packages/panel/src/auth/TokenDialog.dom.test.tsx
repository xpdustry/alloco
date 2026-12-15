import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { EditTokenDialog, MintTokenDialog } from "./TokenDialog.tsx";

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5a";
const PROJECT = "prj_01kbx6z1yq8wqz3y3m2v9n4t5p";
const TOKEN = "tok_01kbx6z1yq8wqz3y3m2v9n4t5e";
const CUSTOM_ROLE = "rol_01kbx6z1yq8wqz3y3m2v9n4t5r";

const ME: Schemas["Me"] = {
  cursor: "c1",
  person: { id: "per_01kbx6z1yq8wqz3y3m2v9n4t5f", username: "ada" },
  sessionId: "ses_01kbx6z1yq8wqz3y3m2v9n4t5g",
  tokenId: null,
  node: {
    console: "none",
    power: "none",
    data: "none",
    config: "none",
    network: "none",
    access: "none",
    node: "none",
  },
};

interface Check {
  readonly action: string;
  readonly targets: {
    readonly grants?: ReadonlyArray<{
      readonly scope?: string;
      readonly category?: string;
      readonly level?: string;
      readonly roleId?: string;
    }>;
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const until = (seen: () => void) =>
  act(async () => {
    await vi.waitFor(seen);
  });

const typed = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

const NODE_VIEWER: Schemas["Me"]["node"] = {
  ...ME.node,
  power: "read",
  network: "read",
  node: "read",
};

const role = (
  id: string,
  name: string,
  levels: Partial<Schemas["Levels"]>,
  organisationId: string | null = ORG,
): Schemas["Role"] => ({
  id,
  organisationId,
  name,
  builtIn: false,
  revision: 1,
  holders: 0,
  levels: { ...ME.node, ...levels },
});

const DEPLOYER = role(CUSTOM_ROLE, "Deployer", {
  console: "write",
  power: "write",
  data: "write",
  config: "write",
  network: "read",
});

const WATCHER = role(
  "rol_01kbx6z1yq8wqz3y3m2v9n4t5w",
  "Watcher",
  { power: "read", network: "read", node: "read", access: "read" },
  null,
);

/** Local noon, so a day ahead never crosses a date line. */
const NOW = new Date(2026, 11, 10, 12);

/**
 * The person holds Write at most in one organisation; on the node, what `node` gives, and
 * nothing above Read of the Node category.
 */
const open = async ({
  org = ORG,
  node = ME.node,
  orgRoles = [],
  nodeRoles = [],
  refuse = false,
}: {
  readonly refuse?: boolean;
  readonly org?: string | null;
  readonly node?: Schemas["Me"]["node"];
  readonly orgRoles?: ReadonlyArray<Schemas["Role"]>;
  readonly nodeRoles?: ReadonlyArray<Schemas["Role"]>;
} = {}) => {
  const minted: Array<Record<string, unknown>> = [];
  const onNode = node.node !== "none";
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/orgs") {
      return json({ cursor: "c1", organisations: [{ id: ORG, name: "xpdustry" }] });
    }
    if (path === `/v1/orgs/${ORG}/projects`) {
      return json({
        cursor: "c1",
        projects: [{ id: PROJECT, organisationId: ORG, name: "games" }],
      });
    }
    if (path === `/v1/projects/${PROJECT}/units`) return json({ cursor: "c1", units: [] });
    if (path === `/v1/orgs/${ORG}/roles`) return json({ cursor: "c1", roles: orgRoles });
    if (path === "/v1/node/roles") return json({ cursor: "c1", roles: nodeRoles });
    if (path === "/v1/me/tokens" && request.method === "POST") {
      minted.push(await request.json());
      if (refuse) {
        return json({ title: "Conflict", status: 409, detail: "The token was refused." }, 409);
      }
      return json({ token: {}, secret: "alloco_secret" });
    }
    if (path === "/v1/checks") {
      const body: { readonly checks: ReadonlyArray<Check> } = await request.json();
      return json({
        cursor: "c1",
        decisions: body.checks.map((check) =>
          check.targets.grants?.some(
            (grant) =>
              grant.level === "full" ||
              (grant.category === "node" && (!onNode || grant.level === "write")),
          ) === true
            ? { status: "deny", reason: "Above your access.", missing: [], extendUrl: null }
            : { status: "allow", reason: null, missing: [], extendUrl: null },
        ),
      });
    }
    return json({}, 404);
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <MeContext value={{ ...ME, node }}>
          <MintTokenDialog org={org} onClose={() => undefined} />
        </MeContext>
      </QueryClientProvider>,
    ),
  );
  const button = (name: string) =>
    [...document.body.querySelectorAll("button")].find((each) => each.textContent?.trim() === name);
  const pills = (group: string) => [
    ...document.body.querySelectorAll<HTMLButtonElement>(`[aria-label="${group}"] button`),
  ];
  const pill = (group: string, name: string) =>
    pills(group).find((each) => each.textContent?.trim() === name);
  const pressed = (group: string) =>
    pills(group)
      .filter((each) => each.getAttribute("aria-pressed") === "true")
      .map((each) => each.textContent?.trim());
  const roleTrigger = () =>
    document.body.querySelector<HTMLElement>('[aria-label="Fill from role"]');
  const roleLabel = () => roleTrigger()?.textContent?.trim() ?? "";
  const openRoles = async () => {
    const trigger = roleTrigger();
    if (trigger === null) throw new Error("the dialog has no role selector");
    await act(async () => trigger.click());
    return vi.waitFor(() => {
      const options = [
        ...document.body.querySelectorAll<HTMLElement>(
          '[data-slot="select-content"][data-open] [role=option]',
        ),
      ];
      if (options.length === 0) throw new Error("no role options yet");
      return options;
    });
  };
  const pickRole = async (label: string) => {
    const options = await openRoles();
    const found = options.find((each) => each.textContent?.trim() === label);
    if (found === undefined) throw new Error(`no ${label} role option`);
    await act(async () => found.click());
  };
  const cell = (category: string, level: string) =>
    document.body.querySelector<HTMLButtonElement>(
      `[role=radiogroup][aria-label="${category}"] [role=radio][aria-label="${level}"]`,
    );
  const status = () => document.body.querySelector('[role="status"]')?.textContent ?? "";
  const named = async (value: string) => {
    const name = document.body.querySelector<HTMLInputElement>("input");
    if (name === null) throw new Error("the dialog has no name field");
    await act(async () => typed(name, value));
  };
  const addScope = async (label: string) => {
    const add = document.body.querySelector<HTMLElement>('[aria-label="Add scope"]');
    await until(() => expect(add?.hasAttribute("data-disabled")).toBe(false));
    await act(async () => add?.click());
    const option = await vi.waitFor(() => {
      const found = [...document.body.querySelectorAll<HTMLElement>("[role=option]")].find(
        (each) => each.textContent?.includes(label) === true,
      );
      if (found === undefined) throw new Error(`no ${label} option yet`);
      return found;
    });
    await act(async () => option.click());
  };
  const create = async () => {
    await until(() => expect(button("Create token")?.disabled).toBe(false));
    await act(async () => button("Create token")?.click());
    await until(() => expect(minted).toHaveLength(1));
    return minted[0];
  };
  return {
    root,
    button,
    pill,
    pressed,
    roleLabel,
    openRoles,
    pickRole,
    cell,
    status,
    named,
    addScope,
    create,
  };
};

describe("New token", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("starts read-only and locks the Node row outside the node and levels above the owner's own", async () => {
    const dialog = await open();
    await until(() =>
      expect(dialog.cell("Config", "Read")?.getAttribute("aria-checked")).toBe("true"),
    );
    expect(dialog.roleLabel()).toBe("Viewer");
    expect(document.body.textContent).toContain("Node scope only");
    expect(dialog.cell("Node", "Read")?.disabled).toBe(true);
    expect(dialog.cell("Node", "Full")?.disabled).toBe(true);
    await until(() => expect(dialog.cell("Data", "Full")?.disabled).toBe(true));
    expect(dialog.cell("Data", "Write")?.disabled).toBe(false);
    expect(document.body.textContent).toContain("Bounded by your own access.");
    await act(async () => dialog.root.unmount());
  });

  it("keeps node health opt-in and adds just Node read without replacing other grants", async () => {
    const dialog = await open({ node: NODE_VIEWER });
    await dialog.named("laptop");
    await until(() => expect(dialog.button("Add Node read")?.disabled).toBe(false));
    expect(document.body.textContent).toContain(
      "Node read adds health, logs, activity and builds.",
    );
    await act(async () => dialog.button("Add Node read")?.click());
    expect(dialog.cell("Node", "Read")?.getAttribute("aria-checked")).toBe("true");
    expect(dialog.cell("Power", "None")?.getAttribute("aria-checked")).toBe("true");
    expect(dialog.button("Add Node read")).toBeUndefined();
    const minted = await dialog.create();
    expect(minted?.["grants"]).toHaveLength(7);
    expect(minted?.["grants"]).toContainEqual({ scope: "node", category: "node", level: "read" });
    await act(async () => dialog.root.unmount());
  });

  it("starts at a name capped where the server stops, and shows a refusal below the fold", async () => {
    const scrolled: Array<Element> = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
      scrolled.push(this);
    });
    const dialog = await open({ refuse: true });
    const name = document.body.querySelector<HTMLInputElement>("input");
    await until(() => expect(document.activeElement).toBe(name));
    expect(name?.maxLength).toBe(64);
    await dialog.named("laptop");
    await dialog.create();
    await until(() => expect(document.body.textContent).toContain("The token was refused."));
    expect(scrolled.some((each) => each.textContent?.includes("The token was refused."))).toBe(
      true,
    );
    vi.restoreAllMocks();
    await act(async () => dialog.root.unmount());
  });

  it("starts on the node as Node Viewer without an organisation", async () => {
    const dialog = await open({ org: null, node: NODE_VIEWER });
    await until(() => expect(dialog.roleLabel()).toBe("Node Viewer"));
    expect(dialog.cell("Node", "Read")?.getAttribute("aria-checked")).toBe("true");
    await act(async () => dialog.root.unmount());
  });

  it("fills the scope from the organisation's roles within the owner's rights, until a cell changes", async () => {
    const dialog = await open({ orgRoles: [DEPLOYER] });
    await until(() => expect(dialog.cell("Data", "Write")?.disabled).toBe(false));
    const options = await dialog.openRoles();
    expect(options.map((each) => each.textContent?.trim())).toEqual([
      "Owner",
      "Host",
      "Operator",
      "Viewer",
      "Deployer",
    ]);
    const option = (name: string) => options.find((each) => each.textContent?.trim() === name);
    expect(option("Owner")?.getAttribute("aria-disabled")).toBe("true");
    expect(option("Host")?.getAttribute("aria-disabled")).toBe("true");
    expect(option("Deployer")?.getAttribute("aria-disabled")).not.toBe("true");

    await act(async () => option("Deployer")?.click());
    expect(dialog.roleLabel()).toBe("Deployer");
    expect(dialog.cell("Config", "Write")?.getAttribute("aria-checked")).toBe("true");
    expect(dialog.cell("Access", "None")?.getAttribute("aria-checked")).toBe("true");

    await dialog.pickRole("Operator");
    expect(dialog.roleLabel()).toBe("Operator");
    await until(() => expect(dialog.cell("Data", "Read")?.disabled).toBe(false));
    await act(async () => dialog.cell("Data", "Read")?.click());
    expect(dialog.roleLabel()).toBe("Fill from role…");

    await dialog.named("claude-sandbox");
    expect(await dialog.create()).toMatchObject({
      name: "claude-sandbox",
      grants: [
        { scope: `org:${ORG}`, category: "access", level: "read" },
        { scope: `org:${ORG}`, category: "config", level: "read" },
        { scope: `org:${ORG}`, category: "power", level: "write" },
        { scope: `org:${ORG}`, category: "data", level: "read" },
        { scope: `org:${ORG}`, category: "console", level: "write" },
        { scope: `org:${ORG}`, category: "network", level: "read" },
      ],
    });
    await act(async () => dialog.root.unmount());
  });

  it("offers the node's roles on the node and the organisation's on its projects", async () => {
    const dialog = await open({ node: NODE_VIEWER, orgRoles: [DEPLOYER], nodeRoles: [WATCHER] });
    await dialog.addScope("Node (all orgs)");
    await until(() => expect(dialog.roleLabel()).toBe("Fill from role…"));
    const nodeOptions = await dialog.openRoles();
    await until(() =>
      expect(nodeOptions.map((each) => each.textContent?.trim())).toEqual([
        "Node Admin",
        "Node Operator",
        "Node Viewer",
        "Watcher",
      ]),
    );
    const nodeAdmin = nodeOptions.find((each) => each.textContent?.trim() === "Node Admin");
    const watcher = nodeOptions.find((each) => each.textContent?.trim() === "Watcher");
    await until(() => expect(watcher?.getAttribute("aria-disabled")).not.toBe("true"));
    expect(nodeAdmin?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => watcher?.click());
    expect(dialog.cell("Node", "Read")?.getAttribute("aria-checked")).toBe("true");
    expect(dialog.cell("Access", "Read")?.getAttribute("aria-checked")).toBe("true");

    await dialog.addScope("games");
    await dialog.pickRole("Deployer");

    await dialog.named("claude-sandbox");
    const minted = await dialog.create();
    expect(minted?.["grants"]).toEqual(
      expect.arrayContaining([
        { scope: "node", category: "node", level: "read" },
        { scope: "node", category: "access", level: "read" },
        { scope: `project:${PROJECT}`, category: "config", level: "write" },
      ]),
    );
    expect(minted?.["grants"]).not.toContainEqual(
      expect.objectContaining({ scope: `project:${PROJECT}`, category: "node" }),
    );
    await act(async () => dialog.root.unmount());
  });

  it("mints a token that never expires and omits any date input", async () => {
    vi.setSystemTime(NOW);
    const dialog = await open();
    expect(dialog.pressed("Expires")).toEqual(["30d"]);
    expect(document.body.querySelector("input[type=date]")).toBeNull();
    const warning = "This token stays active until you revoke it.";
    expect(document.body.textContent).not.toContain(warning);
    await act(async () => dialog.pill("Expires", "Never")?.click());
    expect(dialog.pressed("Expires")).toEqual(["Never"]);
    expect(document.body.textContent).toContain(warning);
    await act(async () => dialog.pill("Expires", "7d")?.click());
    expect(document.body.textContent).not.toContain(warning);
    await act(async () => dialog.pill("Expires", "Never")?.click());
    await dialog.named("claude-sandbox");
    const minted = await dialog.create();
    expect(minted).not.toHaveProperty("expiresAt");
    await act(async () => dialog.root.unmount());
  });

  it("adds a picked scope without blocking the grants already chosen", async () => {
    const dialog = await open();
    await dialog.named("claude-sandbox");
    await until(() => expect(dialog.button("Create token")?.disabled).toBe(false));
    await dialog.addScope("games");
    await until(() => expect(document.body.textContent).toContain("No permissions yet"));
    expect(
      document.body.querySelector('[role=group][aria-label="Permissions on xpdustry › games"]'),
    ).not.toBeNull();
    expect(dialog.roleLabel()).toBe("Fill from role…");
    await until(() => expect(dialog.button("Create token")?.disabled).toBe(false));
    expect(dialog.status()).toBe("6 permissions on 1 scope.");

    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Remove xpdustry"]')?.click(),
    );
    expect(dialog.status()).toBe("Pick at least one permission.");
    expect(dialog.button("Create token")?.disabled).toBe(true);
    await act(async () => dialog.root.unmount());
  });

  it("says why it cannot be created yet", async () => {
    const dialog = await open();
    expect(dialog.status()).toBe("Name the token.");
    expect(dialog.button("Create token")?.disabled).toBe(true);
    await act(async () => dialog.root.unmount());
  });
});

describe("Edit token", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  const openEdit = async ({
    token,
    roles = [],
    canListRoles = true,
    denyGrantChecks = false,
  }: {
    readonly token: Schemas["AgentToken"];
    readonly roles?: ReadonlyArray<Schemas["Role"]>;
    readonly canListRoles?: boolean;
    readonly denyGrantChecks?: boolean;
  }) => {
    const patched: Array<unknown> = [];
    const seenChecks: Array<Check> = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      const path = new URL(request.url).pathname;
      if (path === "/v1/orgs") {
        return json({ cursor: "c1", organisations: [{ id: ORG, name: "xpdustry" }] });
      }
      if (path === `/v1/orgs/${ORG}/projects`) return json({ cursor: "c1", projects: [] });
      if (path === `/v1/orgs/${ORG}/roles`) return json({ cursor: "c1", roles });
      if (path === `/v1/me/tokens/${token.id}` && request.method === "PATCH") {
        const body: Record<string, unknown> = await request.json();
        patched.push(body);
        return json({ ...token, ...body });
      }
      if (path === "/v1/checks") {
        const body: { readonly checks: ReadonlyArray<Check> } = await request.json();
        seenChecks.push(...body.checks);
        return json({
          cursor: "c1",
          decisions: body.checks.map((check) => {
            if (check.action === "role.list") {
              return canListRoles
                ? { status: "allow", reason: null, missing: [], extendUrl: null }
                : { status: "deny", reason: "No role list.", missing: [], extendUrl: null };
            }
            if (denyGrantChecks && check.targets.grants !== undefined) {
              return { status: "deny", reason: "Above your access.", missing: [], extendUrl: null };
            }
            return check.targets.grants?.some(
              (grant) => grant.level === "full" || grant.category === "node",
            ) === true
              ? { status: "deny", reason: "Above your access.", missing: [], extendUrl: null }
              : { status: "allow", reason: null, missing: [], extendUrl: null };
          }),
        });
      }
      return json({}, 404);
    });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () =>
      root.render(
        <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
          <MeContext value={ME}>
            <EditTokenDialog token={token} onClose={() => undefined} />
          </MeContext>
        </QueryClientProvider>,
      ),
    );
    const button = (name: string) =>
      [...document.body.querySelectorAll("button")].find(
        (each) => each.textContent?.trim() === name || each.getAttribute("aria-label") === name,
      );
    const roleLabel = () =>
      document.body
        .querySelector<HTMLElement>('[aria-label="Fill from role"]')
        ?.textContent?.trim() ?? "";
    const pickRole = async (name: string) => {
      const trigger = document.body.querySelector<HTMLElement>('[aria-label="Fill from role"]');
      if (trigger === null) throw new Error("the dialog has no role selector");
      await act(async () => trigger.click());
      const found = await vi.waitFor(() => {
        const match = [
          ...document.body.querySelectorAll<HTMLElement>(
            '[data-slot="select-content"][data-open] [role=option]',
          ),
        ].find((each) => each.textContent?.trim() === name);
        if (match === undefined) throw new Error(`no ${name} role option`);
        return match;
      });
      await until(() => expect(found.getAttribute("aria-disabled")).not.toBe("true"));
      await act(async () => found.click());
    };
    const cell = (category: string, level: string) =>
      document.body.querySelector<HTMLButtonElement>(
        `[role=radiogroup][aria-label="${category}"] [role=radio][aria-label="${level}"]`,
      );
    return { root, patched, seenChecks, button, roleLabel, pickRole, cell };
  };

  it("resolves readable custom roles before freezing drafts and drops them when narrowed", async () => {
    const token: Schemas["AgentToken"] = {
      id: TOKEN,
      name: "deploy-bot",
      ownerId: ME.person.id,
      grants: [{ scope: `org:${ORG}`, roleId: CUSTOM_ROLE }],
      createdAt: "2026-12-01T00:00:00.000Z",
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: null,
    };
    const dialog = await openEdit({
      token,
      roles: [DEPLOYER],
    });
    await until(() =>
      expect(dialog.cell("Config", "Write")?.getAttribute("aria-checked")).toBe("true"),
    );
    expect(document.body.textContent).not.toContain("Roles kept");
    expect(dialog.roleLabel()).toBe("Deployer");
    await dialog.pickRole("Viewer");
    await until(() => expect(dialog.button("Save changes")?.disabled).toBe(false));
    await act(async () => dialog.button("Save changes")?.click());
    await until(() => expect(dialog.patched).toHaveLength(1));
    expect(dialog.patched[0]).toEqual({
      grants: [
        { scope: `org:${ORG}`, category: "access", level: "read" },
        { scope: `org:${ORG}`, category: "config", level: "read" },
        { scope: `org:${ORG}`, category: "power", level: "read" },
        { scope: `org:${ORG}`, category: "data", level: "read" },
        { scope: `org:${ORG}`, category: "console", level: "read" },
        { scope: `org:${ORG}`, category: "network", level: "read" },
      ],
    });
    await act(async () => dialog.root.unmount());
  });

  it("lets unlistable custom roles be removed directly", async () => {
    const token: Schemas["AgentToken"] = {
      id: TOKEN,
      name: "opaque-bot",
      ownerId: ME.person.id,
      grants: [{ scope: `org:${ORG}`, roleId: CUSTOM_ROLE }],
      createdAt: "2026-12-01T00:00:00.000Z",
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: null,
    };
    const dialog = await openEdit({ token, canListRoles: false });
    await until(() => expect(dialog.button("Remove Custom role on xpdustry")).toBeDefined());
    await act(async () => dialog.button("Remove Custom role on xpdustry")?.click());
    expect(document.body.textContent).not.toContain("Roles kept");
    await until(() => expect(dialog.button("Save changes")?.disabled).toBe(false));
    await act(async () => dialog.button("Save changes")?.click());
    await until(() => expect(dialog.patched).toHaveLength(1));
    expect(dialog.patched[0]).toEqual({ grants: [] });
    await act(async () => dialog.root.unmount());
  });

  it("permits a name-only edit without regranting existing permissions", async () => {
    const token: Schemas["AgentToken"] = {
      id: TOKEN,
      name: "old-name",
      ownerId: ME.person.id,
      grants: [{ scope: `org:${ORG}`, category: "config", level: "full" }],
      createdAt: "2026-12-01T00:00:00.000Z",
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: null,
    };
    const dialog = await openEdit({ token, denyGrantChecks: true });
    const name = document.body.querySelector<HTMLInputElement>("input:not([type=date])");
    if (name === null) throw new Error("the dialog has no name field");
    await act(async () => typed(name, "new-name"));
    await until(() => expect(dialog.button("Save changes")?.disabled).toBe(false));
    expect(
      dialog.seenChecks.some(
        (check) => check.action === "token.update" && check.targets.grants === undefined,
      ),
    ).toBe(true);
    await act(async () => dialog.button("Save changes")?.click());
    await until(() => expect(dialog.patched).toHaveLength(1));
    expect(dialog.patched[0]).toEqual({ name: "new-name" });
    await act(async () => dialog.root.unmount());
  });
});
