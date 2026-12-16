import { BuiltInRoles } from "@alloco/contract/pure";
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { delivered, json, until, typed } from "../test/dom.ts";
import { ADA as ME } from "../test/fixtures.ts";
import { EditTokenDialog, MintTokenDialog } from "./TokenDialog.tsx";

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5a";
const PROJECT = "prj_01kbx6z1yq8wqz3y3m2v9n4t5p";
const LATER_PROJECT = "prj_01kbx6z1yq8wqz3y3m2v9n4t5q";
const TOKEN = "tok_01kbx6z1yq8wqz3y3m2v9n4t5e";
const CUSTOM_ROLE = "rol_01kbx6z1yq8wqz3y3m2v9n4t5r";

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

/** What a checked grant gives, a role spread into its levels the way the server reads it. */
const levelsIn = (
  grant: NonNullable<Check["targets"]["grants"]>[number],
  roles: ReadonlyArray<Pick<Schemas["Role"], "id" | "levels">>,
): ReadonlyArray<{ readonly category: string; readonly level: string }> => {
  if (grant.roleId === undefined) {
    return [{ category: grant.category ?? "", level: grant.level ?? "" }];
  }
  const role = [...BuiltInRoles.ALL_ROLES, ...roles].find((each) => each.id === grant.roleId);
  return Object.entries(role?.levels ?? {})
    .filter(
      ([category, level]) => level !== "none" && (category !== "node" || grant.scope === "node"),
    )
    .map(([category, level]) => ({ category, level }));
};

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
  orgs = [{ id: ORG, name: "xpdustry" }],
  orgsHeld,
  unitsHeld,
}: {
  readonly refuse?: boolean;
  readonly org?: string | null;
  /** The organisations the person is in. */
  readonly orgs?: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  /** Holds the list of organisations until it settles. */
  readonly orgsHeld?: Promise<void>;
  /** Holds the project's servers until it settles. */
  readonly unitsHeld?: Promise<void>;
  readonly node?: Schemas["Me"]["node"];
  readonly orgRoles?: ReadonlyArray<Schemas["Role"]>;
  readonly nodeRoles?: ReadonlyArray<Schemas["Role"]>;
} = {}) => {
  const minted: Array<Record<string, unknown>> = [];
  const onNode = node.node !== "none";
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/orgs") {
      await orgsHeld;
      return json({ cursor: "c1", organisations: orgs });
    }
    if (path === `/v1/orgs/${ORG}/projects`) {
      return json({
        cursor: "c1",
        projects: [{ id: PROJECT, organisationId: ORG, name: "games" }],
      });
    }
    if (path === `/v1/projects/${PROJECT}/units`) {
      await unitsHeld;
      return json({ cursor: "c1", units: [] });
    }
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
          check.targets.grants
            ?.flatMap((grant) => levelsIn(grant, [...orgRoles, ...nodeRoles]))
            .some(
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
  const client = createQueryClient({ retryDelay: 0 });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MeContext value={{ ...ME, node }}>
          <MintTokenDialog org={org} onClose={() => undefined} />
        </MeContext>
      </QueryClientProvider>,
    ),
  );
  // The form opens once the organisations are in.
  if (orgsHeld === undefined) {
    await until(() => expect(document.body.querySelector("input")).not.toBeNull());
  }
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
    document.body.querySelector<HTMLElement>('[aria-label="Role to follow"]');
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
    await typed(name, value);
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
    client,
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
    expect(minted?.["grants"]).toEqual([
      { scope: `org:${ORG}`, roleId: BuiltInRoles.VIEWER_ROLE_ID },
      { scope: "node", category: "node", level: "read" },
    ]);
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
    const dialog = await open({ org: null, node: NODE_VIEWER, orgs: [] });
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
    expect(dialog.roleLabel()).toBe("Follow a role…");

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
    await until(() => expect(dialog.roleLabel()).toBe("Follow a role…"));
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
    expect(minted?.["grants"]).toEqual([
      { scope: `org:${ORG}`, roleId: BuiltInRoles.VIEWER_ROLE_ID },
      { scope: "node", roleId: WATCHER.id },
      { scope: `project:${PROJECT}`, roleId: CUSTOM_ROLE },
    ]);
    await act(async () => dialog.root.unmount());
  });

  it("mints a token that never expires, saying so, with no date input", async () => {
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
    // Never is said out loud: the API takes no expiry left out.
    expect(minted).toHaveProperty("expiresAt", null);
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
    expect(dialog.roleLabel()).toBe("Follow a role…");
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

  // Without one, it would start on Node Viewer; with one remembered from the last visit, it would
  // offer an organisation it cannot name yet, or one that is gone.
  it.each([
    ["without an organisation", null],
    ["with the organisation visited last", ORG],
  ])("waits for the organisations before it picks where to start, %s", async (_, org) => {
    const orgs = Promise.withResolvers<void>();
    const dialog = await open({ org, node: NODE_VIEWER, orgsHeld: orgs.promise });
    expect(document.body.textContent).toContain("Loading permissions…");
    await act(async () => orgs.resolve());
    await until(() => expect(dialog.roleLabel()).toBe("Viewer"));
    await act(async () => dialog.root.unmount());
  });

  it("keeps what is typed when organisations that failed to load are read again", async () => {
    const orgs = Promise.reject(new Error("offline"));
    orgs.catch(() => undefined);
    const dialog = await open({ org: null, node: NODE_VIEWER, orgsHeld: orgs });
    await until(() => expect(document.body.querySelector("input")).not.toBeNull());
    await dialog.named("nightly");
    await act(async () => dialog.client.invalidateQueries());
    expect(document.body.querySelector("input")?.value).toBe("nightly");
    await act(async () => dialog.root.unmount());
  });

  it("needs only the organisations to start, not every project's servers", async () => {
    // Fable final 4: it waited for every project, server list and role list.
    const units = Promise.withResolvers<void>();
    const dialog = await open({ org: null, node: NODE_VIEWER, unitsHeld: units.promise });
    expect(dialog.roleLabel()).toBe("Viewer");
    await act(async () => units.resolve());
    await act(async () => dialog.root.unmount());
  });

  it("adds Node read to a node scope it already has, keeping what that scope holds", async () => {
    const dialog = await open({ node: NODE_VIEWER });
    await dialog.addScope("Node (all orgs)");
    await until(() => expect(dialog.cell("Power", "Read")?.disabled).toBe(false));
    await act(async () => dialog.cell("Power", "Read")?.click());
    await until(() => expect(dialog.button("Add Node read")?.disabled).toBe(false));
    await act(async () => dialog.button("Add Node read")?.click());
    expect(dialog.cell("Node", "Read")?.getAttribute("aria-checked")).toBe("true");
    expect(dialog.cell("Power", "Read")?.getAttribute("aria-checked")).toBe("true");
    expect(
      document.body.querySelectorAll('[aria-label="Scopes on this token"] button[aria-pressed]'),
    ).toHaveLength(2);
    await dialog.named("laptop");
    const minted = await dialog.create();
    expect(minted?.["grants"]).toEqual(
      expect.arrayContaining([
        { scope: "node", category: "node", level: "read" },
        { scope: "node", category: "power", level: "read" },
      ]),
    );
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
    node = ME.node,
  }: {
    readonly token: Schemas["AgentToken"];
    /** The roles listed, the organisation's and the node's, told apart by their organisation. */
    readonly roles?: ReadonlyArray<Schemas["Role"]>;
    readonly node?: Schemas["Me"]["node"];
    readonly canListRoles?: boolean;
    readonly denyGrantChecks?: boolean;
  }) => {
    const patched: Array<unknown> = [];
    const seenChecks: Array<Check> = [];
    // The organisation's roles as the node lists them now; `relist` changes them under the open form.
    let listed = roles;
    let listable = canListRoles;
    // Projects as the node lists them; one added later holds its servers until it is let go.
    let projects = [{ id: PROJECT, organisationId: ORG, name: "games" }];
    let unitsHeld: Promise<void> | undefined;
    let unitsAsked: PromiseWithResolvers<void> | undefined;
    vi.stubGlobal("fetch", async (request: Request) => {
      const path = new URL(request.url).pathname;
      if (path === "/v1/orgs") {
        return json({ cursor: "c1", organisations: [{ id: ORG, name: "xpdustry" }] });
      }
      if (path === `/v1/orgs/${ORG}/projects`) {
        return json({ cursor: "c1", projects });
      }
      if (path === `/v1/projects/${PROJECT}/units`) return json({ cursor: "c1", units: [] });
      if (path === `/v1/projects/${LATER_PROJECT}/units`) {
        unitsAsked?.resolve();
        await unitsHeld;
        return json({ cursor: "c1", units: [] });
      }
      if (path === `/v1/orgs/${ORG}/roles`) {
        return json({ cursor: "c1", roles: listed.filter((each) => each.organisationId !== null) });
      }
      if (path === "/v1/node/roles") {
        return json({ cursor: "c1", roles: listed.filter((each) => each.organisationId === null) });
      }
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
              return listable
                ? { status: "allow", reason: null, missing: [], extendUrl: null }
                : { status: "deny", reason: "No role list.", missing: [], extendUrl: null };
            }
            if (denyGrantChecks && check.targets.grants !== undefined) {
              return { status: "deny", reason: "Above your access.", missing: [], extendUrl: null };
            }
            return check.targets.grants
              ?.flatMap((grant) => levelsIn(grant, listed))
              .some((grant) => grant.level === "full" || grant.category === "node") === true
              ? { status: "deny", reason: "Above your access.", missing: [], extendUrl: null }
              : { status: "allow", reason: null, missing: [], extendUrl: null };
          }),
        });
      }
      return json({}, 404);
    });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const client = createQueryClient({ retryDelay: 0 });
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <MeContext value={{ ...ME, node }}>
            <EditTokenDialog token={token} onClose={() => undefined} />
          </MeContext>
        </QueryClientProvider>,
      ),
    );
    // The form opens once the directory has loaded.
    await until(() => expect(host.ownerDocument.querySelector("input")).not.toBeNull(), 5000);
    const button = (name: string) =>
      [...document.body.querySelectorAll("button")].find(
        (each) => each.textContent?.trim() === name || each.getAttribute("aria-label") === name,
      );
    const roleLabel = () =>
      document.body
        .querySelector<HTMLElement>('[aria-label="Role to follow"]')
        ?.textContent?.trim() ?? "";
    const pickRole = async (name: string) => {
      const trigger = document.body.querySelector<HTMLElement>('[aria-label="Role to follow"]');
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
    const scope = async (label: string) => {
      const row = await vi.waitFor(() => {
        const found = [
          ...document.body.querySelectorAll<HTMLButtonElement>(
            '[aria-label="Scopes on this token"] button[aria-pressed]',
          ),
        ].find((each) => each.textContent?.startsWith(label) === true);
        if (found === undefined) throw new Error(`no ${label} scope yet`);
        return found;
      });
      await act(async () => row.click());
    };
    const set = async (category: string, level: string) => {
      await until(() => expect(cell(category, level)?.disabled).toBe(false));
      await act(async () => cell(category, level)?.click());
    };
    const save = async () => {
      await until(() => expect(button("Save changes")?.disabled).toBe(false));
      await act(async () => button("Save changes")?.click());
      await until(() => expect(patched).toHaveLength(1));
      return patched[0];
    };
    const note = () => document.body.querySelector('[role="note"]')?.textContent ?? null;
    const dialog = {
      root,
      patched,
      seenChecks,
      button,
      roleLabel,
      pickRole,
      cell,
      scope,
      set,
      save,
      note,
      relist: async (next: ReadonlyArray<Schemas["Role"]>, canList = true) => {
        listed = next;
        listable = canList;
        await act(async () => client.invalidateQueries());
      },
      /** A project appears elsewhere; its servers are read once `release` is called. */
      addProject: async () => {
        const held = Promise.withResolvers<void>();
        unitsHeld = held.promise;
        unitsAsked = Promise.withResolvers<void>();
        projects = [...projects, { id: LATER_PROJECT, organisationId: ORG, name: "lobby" }];
        await act(async () => void client.invalidateQueries());
        // Its servers are being read: the directory is loading again.
        await act(async () => unitsAsked?.promise);
        return () => act(async () => held.resolve());
      },
      status: () =>
        [...document.body.querySelectorAll("[role=dialog] [role=status]")]
          .map((each) => each.textContent ?? "")
          .join(" "),
    };
    return dialog;
  };

  const tokenWith = (grants: Schemas["AgentToken"]["grants"]): Schemas["AgentToken"] => ({
    id: TOKEN,
    name: "deploy-bot",
    ownerId: ME.person.id,
    grants,
    createdAt: "2026-12-01T00:00:00.000Z",
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  });

  const OPERATOR = { scope: `org:${ORG}`, roleId: BuiltInRoles.OPERATOR_ROLE_ID };

  /** What the scope list says each scope holds. */
  const rowText = () =>
    document.body.querySelector('[aria-label="Scopes on this token"]')?.textContent ?? "";

  it("keeps the role of a scope the owner leaves alone", async () => {
    const dialog = await openEdit({
      token: tokenWith([
        OPERATOR,
        { scope: `project:${PROJECT}`, category: "data", level: "read" },
      ]),
    });
    await dialog.scope("xpdustry › games");
    await dialog.set("Console", "Read");
    expect(await dialog.save()).toEqual({
      grants: [
        OPERATOR,
        { scope: `project:${PROJECT}`, category: "data", level: "read" },
        { scope: `project:${PROJECT}`, category: "console", level: "read" },
      ],
    });
    await act(async () => dialog.root.unmount());
  });

  it("keeps a role and the levels beside it, raising a level beside the role", async () => {
    const beside = { scope: `org:${ORG}`, category: "config", level: "write" } as const;
    const dialog = await openEdit({ token: tokenWith([OPERATOR, beside]) });
    await until(() => expect(dialog.roleLabel()).toBe("Operator + Config write"));
    expect(dialog.cell("Config", "Write")?.getAttribute("aria-checked")).toBe("true");
    await dialog.set("Network", "Write");
    expect(dialog.roleLabel()).toBe("Operator + Config write +1");
    expect(rowText()).toContain("Operator + Config write +1");
    expect(dialog.note()).toBeNull();
    expect(await dialog.save()).toEqual({
      grants: [OPERATOR, beside, { scope: `org:${ORG}`, category: "network", level: "write" }],
    });
    await act(async () => dialog.root.unmount());
  });

  it("drops the levels held above a role when the role is picked again", async () => {
    const beside = { scope: `org:${ORG}`, category: "config", level: "write" } as const;
    const dialog = await openEdit({ token: tokenWith([OPERATOR, beside]) });
    await until(() => expect(dialog.roleLabel()).toBe("Operator + Config write"));
    await dialog.pickRole("Operator");
    expect(dialog.roleLabel()).toBe("Operator");
    expect(dialog.cell("Config", "Read")?.getAttribute("aria-checked")).toBe("true");
    expect(await dialog.save()).toEqual({ grants: [OPERATOR] });
    await act(async () => dialog.root.unmount());
  });

  it("shows a custom role as it is now when it changes under the open form", async () => {
    const custom = { scope: `org:${ORG}`, roleId: CUSTOM_ROLE };
    const dialog = await openEdit({
      token: tokenWith([custom]),
      roles: [{ ...DEPLOYER, levels: { ...DEPLOYER.levels, config: "read" } }],
    });
    await until(() =>
      expect(dialog.cell("Config", "Read")?.getAttribute("aria-checked")).toBe("true"),
    );
    await dialog.relist([DEPLOYER]);
    await until(() =>
      expect(dialog.cell("Config", "Write")?.getAttribute("aria-checked")).toBe("true"),
    );
    expect(dialog.roleLabel()).toBe("Deployer");
    await act(async () => dialog.root.unmount());
  });

  it("keeps a custom role that stops being listed under the open form, and says so", async () => {
    const custom = { scope: `org:${ORG}`, roleId: CUSTOM_ROLE };
    const dialog = await openEdit({ token: tokenWith([custom]), roles: [DEPLOYER] });
    await until(() => expect(dialog.roleLabel()).toBe("Deployer"));
    await dialog.relist([]);
    await until(() =>
      expect(dialog.note()).toBe(
        "Custom role can no longer be read here. The token keeps it, and levels set here add to it.",
      ),
    );
    await dialog.set("Console", "Read");
    expect(await dialog.save()).toEqual({
      grants: [custom, { scope: `org:${ORG}`, category: "console", level: "read" }],
    });
    await act(async () => dialog.root.unmount());
  });

  it("tells a custom role's later changes stop reaching a scope set by hand", async () => {
    const custom = { scope: `org:${ORG}`, roleId: CUSTOM_ROLE };
    const dialog = await openEdit({ token: tokenWith([custom]), roles: [DEPLOYER] });
    await until(() => expect(dialog.roleLabel()).toBe("Deployer"));
    await dialog.set("Data", "Read");
    expect(dialog.note()).toBe(
      "Set by hand: later changes to Deployer no longer reach this scope.",
    );
    await act(async () => dialog.root.unmount());
  });

  it("sets a scope by hand when a level goes below its role, and says so", async () => {
    const dialog = await openEdit({ token: tokenWith([OPERATOR]) });
    await until(() => expect(dialog.roleLabel()).toBe("Operator"));
    await dialog.set("Data", "Read");
    expect(dialog.roleLabel()).toBe("Follow a role…");
    // Built-in roles never change, so there is nothing later for the scope to miss.
    expect(dialog.note()).toBe("Set by hand instead of Operator.");
    expect(await dialog.save()).toEqual({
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

  it("keeps a role it cannot read while a level changes beside it, and replaces it with a picked one", async () => {
    const custom = { scope: `org:${ORG}`, roleId: CUSTOM_ROLE };
    const levels = { scope: `org:${ORG}`, category: "data", level: "read" } as const;
    const dialog = await openEdit({ token: tokenWith([custom, levels]), canListRoles: false });
    await until(() => expect(rowText()).toContain("Custom role"));
    await dialog.set("Console", "Read");
    expect(rowText()).toContain("Custom role");
    await dialog.pickRole("Viewer");
    expect(rowText()).not.toContain("Custom role");
    expect(dialog.note()).toBeNull();
    expect(await dialog.save()).toEqual({
      grants: [{ scope: `org:${ORG}`, roleId: BuiltInRoles.VIEWER_ROLE_ID }],
    });
    await act(async () => dialog.root.unmount());
  });

  it("shows a readable custom role's levels and stores a picked role as the role", async () => {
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
    expect(dialog.roleLabel()).toBe("Deployer");
    await dialog.pickRole("Viewer");
    expect(dialog.note()).toBeNull();
    expect(await dialog.save()).toEqual({
      grants: [{ scope: `org:${ORG}`, roleId: BuiltInRoles.VIEWER_ROLE_ID }],
    });
    await act(async () => dialog.root.unmount());
  });

  it("removes a role it cannot read with its scope", async () => {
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
    await until(() => expect(rowText()).toContain("Custom role"));
    await act(async () => dialog.button("Remove xpdustry")?.click());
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
      grants: [OPERATOR, { scope: `org:${ORG}`, category: "config", level: "full" }],
      createdAt: "2026-12-01T00:00:00.000Z",
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: null,
    };
    const dialog = await openEdit({ token, denyGrantChecks: true });
    const name = document.body.querySelector<HTMLInputElement>("input:not([type=date])");
    if (name === null) throw new Error("the dialog has no name field");
    await typed(name, "new-name");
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

  it("stops showing a role as it was once its list can no longer be read", async () => {
    // Fable 1: a cached list must not go on answering for a role after role.list is refused.
    const custom = { scope: `org:${ORG}`, roleId: CUSTOM_ROLE };
    const dialog = await openEdit({
      token: tokenWith([custom]),
      roles: [{ ...DEPLOYER, levels: { ...DEPLOYER.levels, config: "read" } }],
    });
    await until(() =>
      expect(dialog.cell("Config", "Read")?.getAttribute("aria-checked")).toBe("true"),
    );
    await dialog.relist([{ ...DEPLOYER, levels: { ...DEPLOYER.levels, config: "write" } }], false);
    await until(() =>
      expect(dialog.note()).toBe(
        "Custom role can no longer be read here. The token keeps it, and levels set here add to it.",
      ),
    );
    expect(dialog.cell("Config", "None")?.getAttribute("aria-checked")).toBe("true");
    // A scope on a role it cannot read is not empty.
    const reach = document.body.querySelector(
      '[aria-label="Scopes on this token"] button span + span',
    );
    expect(reach?.textContent).toBe("Custom role");
    expect(reach?.className).not.toContain("italic");
    await dialog.set("Console", "Read");
    await until(() =>
      expect(dialog.status()).toContain("1 permission and 1 unreadable role on 1 scope."),
    );
    expect(await dialog.save()).toEqual({
      grants: [custom, { scope: `org:${ORG}`, category: "console", level: "read" }],
    });
    await act(async () => dialog.root.unmount());
  });

  it("stops showing a node role as it was once the node's list can no longer be read", async () => {
    // Fable final 5: the node half of the gate on cached role lists.
    const watcher = { scope: "node", roleId: WATCHER.id };
    const dialog = await openEdit({
      token: tokenWith([watcher]),
      roles: [WATCHER],
      node: NODE_VIEWER,
    });
    await until(() =>
      expect(dialog.cell("Power", "Read")?.getAttribute("aria-checked")).toBe("true"),
    );
    await dialog.relist([{ ...WATCHER, levels: { ...WATCHER.levels, power: "write" } }], false);
    await until(() =>
      expect(dialog.note()).toBe(
        "Custom role can no longer be read here. The token keeps it, and levels set here add to it.",
      ),
    );
    expect(dialog.cell("Power", "None")?.getAttribute("aria-checked")).toBe("true");
    await act(async () => dialog.root.unmount());
  });

  it("names a role unreadable from the start in its scope's pane, and sends it back on save", async () => {
    // Fable 6 and case K: the role is said so where its scope is edited, and saved.
    const custom = { scope: `org:${ORG}`, roleId: CUSTOM_ROLE };
    const data = { scope: `org:${ORG}`, category: "data", level: "read" } as const;
    const dialog = await openEdit({ token: tokenWith([custom, data]), canListRoles: false });
    await until(() =>
      expect(dialog.note()).toBe(
        "Custom role can no longer be read here. The token keeps it, and levels set here add to it.",
      ),
    );
    await dialog.set("Console", "Read");
    // No number of levels is claimed for the role: only those held beside it are counted.
    await until(() =>
      expect(dialog.status()).toContain("2 permissions and 1 unreadable role on 1 scope."),
    );
    expect(await dialog.save()).toEqual({
      grants: [custom, data, { scope: `org:${ORG}`, category: "console", level: "read" }],
    });
    await act(async () => dialog.root.unmount());
  });

  it("shows a role that becomes readable under the open form as it is", async () => {
    // Fable final 2: a role unreadable as the form opened went on reading "can no longer be read".
    const custom = { scope: `org:${ORG}`, roleId: CUSTOM_ROLE };
    const data = { scope: `org:${ORG}`, category: "data", level: "read" } as const;
    const dialog = await openEdit({
      token: tokenWith([custom, data]),
      roles: [DEPLOYER],
      canListRoles: false,
    });
    await until(() => expect(dialog.note()).toContain("can no longer be read here"));
    await dialog.relist([DEPLOYER]);
    await until(() => expect(dialog.roleLabel()).toBe("Deployer + Data read"));
    expect(dialog.note()).toBeNull();
    expect(dialog.cell("Config", "Write")?.getAttribute("aria-checked")).toBe("true");
    expect(rowText()).toContain("Deployer + Data read");
    await act(async () => dialog.root.unmount());
  });

  it("sends back a role it cannot read when another level changes", async () => {
    // Fable case K.
    const custom = { scope: `org:${ORG}`, roleId: CUSTOM_ROLE };
    const data = { scope: `project:${PROJECT}`, category: "data", level: "read" } as const;
    const dialog = await openEdit({ token: tokenWith([custom, data]), canListRoles: false });
    await dialog.scope("xpdustry › games");
    await dialog.set("Console", "Read");
    const saved = await dialog.save();
    expect(saved).toEqual({
      grants: [custom, data, { scope: `project:${PROJECT}`, category: "console", level: "read" }],
    });
    await act(async () => dialog.root.unmount());
  });

  it("does not promise the token keeps a role picked here that can no longer be read", async () => {
    // Fable 8: a role picked and not saved yet is not on the token.
    const dialog = await openEdit({ token: tokenWith([OPERATOR]), roles: [DEPLOYER] });
    await until(() => expect(dialog.roleLabel()).toBe("Operator"));
    await dialog.pickRole("Deployer");
    await dialog.relist([]);
    await until(() =>
      expect(dialog.note()).toBe(
        "Custom role can no longer be read here, so what it gives is not shown.",
      ),
    );
    // The select must not put back the role it opened with when the picked one leaves its list.
    expect(rowText()).toContain("Custom role");
    // The footer does not call it kept either.
    expect(dialog.status()).toContain("1 unreadable role on 1 scope.");
    expect(await dialog.save()).toEqual({ grants: [{ scope: `org:${ORG}`, roleId: CUSTOM_ROLE }] });
    await act(async () => dialog.root.unmount());
  });

  it("keeps every level held beside a role in sight, and drops them when the role is picked again", async () => {
    // Neon N1: Config read beside Operator, which gives it too, is still stored apart.
    const beside = { scope: `org:${ORG}`, category: "config", level: "read" } as const;
    const dialog = await openEdit({ token: tokenWith([OPERATOR, beside]) });
    await until(() => expect(dialog.roleLabel()).toBe("Operator + Config read"));
    expect(rowText()).toContain("Operator + Config read");
    await dialog.pickRole("Operator");
    expect(dialog.roleLabel()).toBe("Operator");
    expect(await dialog.save()).toEqual({ grants: [OPERATOR] });
    await act(async () => dialog.root.unmount());
  });

  it("keeps the open form and its edits while a project appears elsewhere", async () => {
    // With a kept role, the form used to close while the directory read the new project.
    const custom = { scope: `org:${ORG}`, roleId: CUSTOM_ROLE };
    const data = { scope: `org:${ORG}`, category: "data", level: "read" } as const;
    const dialog = await openEdit({ token: tokenWith([custom, data]), canListRoles: false });
    await until(() => expect(dialog.cell("Console", "Read")?.disabled).toBe(false));
    await dialog.set("Console", "Read");
    const release = await dialog.addProject();
    await delivered();
    expect(document.body.textContent).not.toContain("Loading permissions");
    expect(dialog.cell("Console", "Read")?.getAttribute("aria-checked")).toBe("true");
    await release();
    expect(dialog.cell("Console", "Read")?.getAttribute("aria-checked")).toBe("true");
    await act(async () => dialog.root.unmount());
  });
});
