import { BuiltInRoles, Permissions } from "@alloco/contract/pure";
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
      readonly permission?: string;
      readonly roleId?: string;
    }>;
  };
}

const NODE_VIEWER: Schemas["Me"]["node"] = ["status.read", "node.read"];

const role = (
  id: string,
  name: string,
  permissions: ReadonlyArray<Schemas["Permission"]>,
  organisationId: string | null = ORG,
): Schemas["Role"] => ({
  id,
  organisationId,
  name,
  builtIn: false,
  revision: 1,
  holders: 0,
  permissions: [...permissions],
});

const DEPLOYER = role(CUSTOM_ROLE, "Deployer", [
  "console.read",
  "console.send",
  "power.control",
  "power.update",
  "files.read",
  "files.write",
  "settings.read",
  "settings.write",
]);

/** Deployer as it was before it could edit settings. */
const EARLIER_DEPLOYER: Schemas["Role"] = {
  ...DEPLOYER,
  permissions: DEPLOYER.permissions.filter((each) => each !== "settings.write"),
};

const WATCHER = role(
  "rol_01kbx6z1yq8wqz3y3m2v9n4t5w",
  "Watcher",
  ["node.read", "members.read"],
  null,
);

/** What the person holds in the organisation: Operator, with settings and the network on top. */
const HELD = new Set<string>([
  ...(BuiltInRoles.ALL_ROLES.find((each) => each.id === BuiltInRoles.OPERATOR_ROLE_ID)
    ?.permissions ?? []),
  "settings.write",
  "network.manage",
  "network.forward",
  // Whoever holds anything in the organisation sees it.
  ...Permissions.FLOOR,
]);

/** Above the person: what they lack, and on the node anything beyond reading it, if even that. */
const above = (permission: string, onNode: boolean) =>
  !HELD.has(permission) && !(onNode && permission === "node.read");

/** What a checked grant gives, a role spread into its permissions the way the server reads it. */
const permissionsIn = (
  grant: NonNullable<Check["targets"]["grants"]>[number],
  roles: ReadonlyArray<Pick<Schemas["Role"], "id" | "permissions">>,
): ReadonlyArray<string> => {
  if (grant.roleId === undefined) return [grant.permission ?? ""];
  const found = [...BuiltInRoles.ALL_ROLES, ...roles].find((each) => each.id === grant.roleId);
  return (found?.permissions ?? []).filter(
    (permission) => !Permissions.NODE_ONLY.has(permission) || grant.scope === "node",
  );
};

/** The outline's row for a permission, by the label it starts with. */
const permissionRow = (label: string) =>
  [
    ...document.body.querySelectorAll<HTMLElement>(
      '[role=tree] [role=treeitem]:not([aria-level="1"])',
    ),
  ].find((each) => each.textContent?.startsWith(label) === true);

/** Whether the outline ticks a permission: `"true"`, `"false"`, or undefined when not listed. */
const ticked = (label: string) => permissionRow(label)?.getAttribute("aria-checked") ?? undefined;

const locked = (label: string) => permissionRow(label)?.getAttribute("aria-disabled") === "true";

/** Unfolds every group of the outline, so each permission has a row. */
const unfold = async () => {
  const all = document.body.querySelector<HTMLButtonElement>('[aria-label="Unfold all"]');
  if (all !== null) await act(async () => all.click());
};

/** Ticks or unticks a permission once the checks let it be chosen. */
const tick = async (label: string) => {
  await unfold();
  await until(() => {
    expect(permissionRow(label)).toBeDefined();
    expect(locked(label)).toBe(false);
  });
  await act(async () => permissionRow(label)?.click());
};

/** Local noon, so a day ahead never crosses a date line. */
const NOW = new Date(2026, 11, 10, 12);

/**
 * The person holds what `HELD` says in one organisation; on the node, what `node` gives, and
 * nothing above reading the node itself.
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
  plain = false,
  holds,
  checksFail = false,
}: {
  /** The only places the person may give anything on; everywhere they see, when left out. */
  readonly holds?: ReadonlyArray<string>;
  /** The node fails to answer what the person may give. */
  readonly checksFail?: boolean;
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
  /** Left as it opens, read-only, instead of choosing by hand. */
  readonly plain?: boolean;
} = {}) => {
  const minted: Array<Record<string, unknown>> = [];
  const onNode = node.includes("node.read");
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
      if (checksFail) return json({ title: "Internal error", status: 500 }, 500);
      const body: { readonly checks: ReadonlyArray<Check> } = await request.json();
      // A refusal names what is lacked where, as the node does.
      const lacking = (grant: NonNullable<Check["targets"]["grants"]>[number]) =>
        permissionsIn(grant, [...orgRoles, ...nodeRoles])
          .filter((permission) => above(permission, onNode))
          .map((permission) => ({ kind: "permission", permission, scope: grant.scope }));
      return json({
        cursor: "c1",
        decisions: body.checks.map((check) => {
          if (
            check.targets.grants?.some(
              (grant) => holds !== undefined && !holds.includes(grant.scope ?? ""),
            ) === true
          ) {
            return { status: "deny", reason: "Above your access.", missing: [], extendUrl: null };
          }
          const missing = (check.targets.grants ?? []).flatMap(lacking);
          return missing.length > 0
            ? { status: "deny", reason: "Missing rights.", missing, extendUrl: null }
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
  // The form opens once the organisations are in, read-only; most tests choose by hand.
  if (orgsHeld === undefined) {
    await until(() => expect(document.body.querySelector("input")).not.toBeNull());
    if (!plain) await act(async () => pill("Access", "Choose")?.click());
  }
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
  // The footer's status, after any warning the form shows above it.
  const status = () =>
    [...document.body.querySelectorAll('[role="status"]')].at(-1)?.textContent ?? "";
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

  it("starts read-only, lists the node's permissions on the node only and locks those above the owner's own", async () => {
    const dialog = await open();
    await unfold();
    await until(() => expect(ticked("View settings and builds")).toBe("true"));
    expect(dialog.roleLabel()).toBe("Viewer");
    expect(permissionRow("View node health, logs and activity")).toBeUndefined();
    // Every row is locked until the checks answer: wait for one they allow.
    await until(() => expect(locked("Edit files and create backups")).toBe(false));
    expect(locked("Restore, delete and schedule backups")).toBe(true);
    // Each locked row says it short; where the owner lacks them is said once, by the place's name.
    expect(permissionRow("Restore, delete and schedule backups")?.textContent).toContain(
      "Not yours to give",
    );
    expect(document.body.textContent).not.toContain(ORG);
    expect(document.body.textContent).not.toContain("Missing");
    expect(document.body.textContent).toContain(
      "You lack what is marked “Not yours to give” on xpdustry.",
    );
    expect(document.body.textContent).toContain("Bounded by your own access.");
    await act(async () => dialog.root.unmount());
  });

  it("clears a group whose other rows are above the owner's own, and ticks it again", async () => {
    const dialog = await open();
    await unfold();
    await until(() => expect(locked("Edit files and create backups")).toBe(false));
    expect(locked("Invite, change and remove members")).toBe(true);
    const access = () =>
      document.body.querySelector<HTMLElement>('[role=treeitem][aria-label^="Access,"]');
    expect(access()?.getAttribute("aria-label")).toBe("Access, 1 of 4");
    await act(async () => access()?.querySelector("button")?.click());
    expect(ticked("View members, roles and invites")).toBe("false");
    expect(access()?.getAttribute("aria-label")).toBe("Access, 0 of 4");
    await act(async () => access()?.querySelector("button")?.click());
    expect(ticked("View members, roles and invites")).toBe("true");
    expect(ticked("Invite, change and remove members")).toBe("false");
    await act(async () => dialog.root.unmount());
  });

  it("keeps node health opt-in and adds just node.read without replacing other grants", async () => {
    const dialog = await open({ node: NODE_VIEWER });
    await dialog.named("laptop");
    await until(() => expect(dialog.button("Add to token")?.disabled).toBe(false));
    expect(document.body.textContent).toContain("View node health, logs and activity, and builds.");
    await act(async () => dialog.button("Add to token")?.click());
    await unfold();
    expect(ticked("View node health, logs and activity")).toBe("true");
    expect(ticked("Start, stop, restart and resolve alerts")).toBe("false");
    expect(dialog.button("Add to token")).toBeUndefined();
    const minted = await dialog.create();
    expect(minted?.["grants"]).toEqual([
      { scope: `org:${ORG}`, roleId: BuiltInRoles.VIEWER_ROLE_ID },
      { scope: "node", permission: "node.read" },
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
    await unfold();
    expect(ticked("View node health, logs and activity")).toBe("true");
    await act(async () => dialog.root.unmount());
  });

  it("fills the scope from the organisation's roles within the owner's rights, until a permission changes", async () => {
    const dialog = await open({ orgRoles: [DEPLOYER] });
    await unfold();
    await until(() => expect(locked("Edit files and create backups")).toBe(false));
    const options = await dialog.openRoles();
    expect(options.map((each) => each.textContent?.trim())).toEqual([
      "Owner",
      "Host",
      "Maintainer",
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
    expect(ticked("Edit settings")).toBe("true");
    expect(ticked("View members, roles and invites")).toBe("false");

    await dialog.pickRole("Operator");
    expect(dialog.roleLabel()).toBe("Operator");
    await tick("Edit files and create backups");
    expect(dialog.roleLabel()).toBe("Follow a role…");

    await dialog.named("claude-sandbox");
    expect(await dialog.create()).toMatchObject({
      name: "claude-sandbox",
      grants: [
        { scope: `org:${ORG}`, permission: "console.read" },
        { scope: `org:${ORG}`, permission: "console.send" },
        { scope: `org:${ORG}`, permission: "power.control" },
        { scope: `org:${ORG}`, permission: "power.update" },
        { scope: `org:${ORG}`, permission: "files.read" },
        { scope: `org:${ORG}`, permission: "settings.read" },
        { scope: `org:${ORG}`, permission: "members.read" },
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
        // The organisations' built-in roles, held on the node in every organisation.
        "Owner",
        "Host",
        "Maintainer",
        "Operator",
        "Viewer",
      ]),
    );
    const nodeAdmin = nodeOptions.find((each) => each.textContent?.trim() === "Node Admin");
    const watcher = nodeOptions.find((each) => each.textContent?.trim() === "Watcher");
    await until(() => expect(watcher?.getAttribute("aria-disabled")).not.toBe("true"));
    expect(nodeAdmin?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => watcher?.click());
    await unfold();
    expect(ticked("View node health, logs and activity")).toBe("true");
    expect(ticked("View accounts, members, roles and invites")).toBe("true");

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
    await until(() => {
      const said = [...document.body.querySelectorAll("dd")].map((each) => each.textContent);
      const { origin } = window.location;
      expect(said).toEqual([`${origin}/v1/mcp`, `alloco mcp setup --http --url ${origin}`]);
    });
    await act(async () => dialog.root.unmount());
  });

  it("adds a picked scope without blocking the grants already chosen", async () => {
    const dialog = await open();
    await dialog.named("claude-sandbox");
    await until(() => expect(dialog.button("Create token")?.disabled).toBe(false));
    await dialog.addScope("games");
    await until(() => expect(document.body.textContent).toContain("No permissions yet"));
    expect(
      document.body.querySelector('[role=tree][aria-label="Permissions on xpdustry › games"]'),
    ).not.toBeNull();
    expect(dialog.roleLabel()).toBe("Follow a role…");
    await until(() => expect(dialog.button("Create token")?.disabled).toBe(false));
    // Viewer, with what comes with any access: the outline ticks five.
    expect(dialog.status()).toBe("5 permissions on 1 scope.");

    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Remove xpdustry"]')?.click(),
    );
    expect(dialog.status()).toBe("Pick at least one permission.");
    expect(dialog.button("Create token")?.disabled).toBe(true);
    await act(async () => dialog.root.unmount());
  });

  it("mints a token that only sees a place, by its floor alone", async () => {
    const dialog = await open();
    await dialog.named("watcher");
    await dialog.addScope("games");
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Remove xpdustry"]')?.click(),
    );
    await tick("View status, usage and addresses");
    expect(ticked("View status, usage and addresses")).toBe("true");
    await until(() => expect(dialog.status()).toBe("1 permission on 1 scope."));
    expect(document.body.textContent).toContain("Sees this place");
    expect((await dialog.create())?.["grants"]).toEqual([
      { scope: `project:${PROJECT}`, permission: "status.read" },
    ]);
    await act(async () => dialog.root.unmount());
  });

  it("starts read-only, and mints Viewer where it starts unless another choice is made", async () => {
    const dialog = await open({ plain: true });
    expect(dialog.pressed("Access")).toEqual(["Read-only, for agents"]);
    expect(document.body.textContent).toContain("Viewer on xpdustry (read-only).");
    expect(document.body.querySelector('[aria-label="Add scope"]')).toBeNull();
    await dialog.named("agent");
    const minted = await dialog.create();
    expect(minted).toMatchObject({
      name: "agent",
      grants: [{ scope: `org:${ORG}`, roleId: BuiltInRoles.VIEWER_ROLE_ID }],
    });
    expect(Object.keys(minted ?? {})).not.toContain("followsOwner");
    await act(async () => dialog.root.unmount());
  });

  it("starts someone in one project on that project, and names it", async () => {
    const dialog = await open({ plain: true, holds: [`project:${PROJECT}`] });
    expect(document.body.textContent).toContain("Viewer on xpdustry › games (read-only).");
    await dialog.named("agent");
    const minted = await dialog.create();
    expect(minted?.["grants"]).toEqual([
      { scope: `project:${PROJECT}`, roleId: BuiltInRoles.VIEWER_ROLE_ID },
    ]);
    await act(async () => dialog.root.unmount());
  });

  it("says when there is nothing to read, and leads on to choosing", async () => {
    const dialog = await open({ plain: true, holds: [] });
    expect(dialog.pressed("Access")).toEqual(["Read-only, for agents"]);
    expect(document.body.textContent).toContain(
      "You can't grant the Viewer role. Choose individual permissions instead.",
    );
    await act(async () => dialog.button("Choose what it may do")?.click());
    expect(dialog.pressed("Access")).toEqual(["Choose"]);
    expect(document.body.querySelector('[aria-label="Add scope"]')).not.toBeNull();
    await act(async () => dialog.root.unmount());
  });

  it("says it could not check, not that too little is held, when the node fails to answer", async () => {
    const dialog = await open({ plain: true, checksFail: true });
    expect(document.body.textContent).toContain("alloco couldn't check your permissions.");
    expect(document.body.textContent).not.toContain("You can't grant the Viewer role");
    await act(async () => dialog.root.unmount());
  });

  it("mints a token the same as the account, saying what it means, with a date", async () => {
    const dialog = await open({ plain: true });
    await act(async () => dialog.pill("Access", "Same as my account")?.click());
    expect(dialog.pressed("Expires")).toEqual(["30d"]);
    const notice = document.body.querySelector('[role="note"]');
    const date = notice?.querySelector("time");
    // A date, never "until in 30 days"; and what it leaves behind is said too.
    expect(date?.textContent).toMatch(/^\d{1,2} \w+ \d{4}$/u);
    expect(notice?.textContent).toBe(
      `Anyone with this token can do nearly everything you can until ${date?.textContent}. Invitations and permissions granted with it survive expiry.`,
    );
    expect(document.body.querySelector('[aria-label="Add scope"]')).toBeNull();
    await dialog.named("laptop");
    await until(() =>
      expect(dialog.status()).toBe("Follows your account permissions until expiry."),
    );
    const minted = await dialog.create();
    expect(minted).toMatchObject({ name: "laptop", grants: [], followsOwner: true });
    expect(minted?.["expiresAt"]).toEqual(expect.any(String));
    await act(async () => dialog.root.unmount());
  });

  it("offers Never on every kind of token, warning without blocking", async () => {
    vi.setSystemTime(NOW);
    const dialog = await open({ plain: true });
    const warning = "This token stays active until you revoke it.";
    for (const kind of ["Read-only, for agents", "Same as my account", "Choose"]) {
      await act(async () => dialog.pill("Access", kind)?.click());
      expect(dialog.pill("Expires", "Never")?.disabled, kind).toBe(false);
    }
    await act(async () => dialog.pill("Expires", "Never")?.click());
    expect(document.body.textContent).toContain(warning);
    // Switching kinds keeps the choice: nothing quietly picks a date instead.
    await act(async () => dialog.pill("Access", "Same as my account")?.click());
    expect(dialog.pressed("Expires")).toEqual(["Never"]);
    expect(document.body.textContent).toContain(warning);
    expect(document.body.querySelector('[role="note"]')?.textContent).toBe(
      "Anyone with this token can do nearly everything you can until you revoke it. Invitations and permissions granted with it survive revocation.",
    );
    await dialog.named("forever");
    await until(() =>
      expect(dialog.status()).toBe("Follows your account permissions until revoked."),
    );
    const minted = await dialog.create();
    expect(minted).toMatchObject({
      name: "forever",
      grants: [],
      followsOwner: true,
      expiresAt: null,
    });
    await act(async () => dialog.root.unmount());
  });

  it("goes back to Viewer where it started when Read-only is picked again", async () => {
    const dialog = await open();
    await tick("Edit files and create backups");
    expect(dialog.roleLabel()).toBe("Viewer + Edit files and create backups");
    await act(async () => dialog.pill("Access", "Read-only, for agents")?.click());
    await act(async () => dialog.pill("Access", "Choose")?.click());
    expect(dialog.roleLabel()).toBe("Viewer");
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
    expect(document.body.querySelector("[role=dialog]")).toBeNull();
    await act(async () => orgs.resolve());
    // It opens read-only, on Viewer of the organisation it starts in.
    await until(() => expect(document.body.textContent).toContain("Viewer on xpdustry"));
    expect(dialog.pressed("Access")).toEqual(["Read-only, for agents"]);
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
    const units = Promise.withResolvers<void>();
    const dialog = await open({ org: null, node: NODE_VIEWER, unitsHeld: units.promise });
    expect(dialog.roleLabel()).toBe("Viewer");
    await act(async () => units.resolve());
    await act(async () => dialog.root.unmount());
  });

  it("adds node.read to a node scope it already has, keeping what that scope holds", async () => {
    const dialog = await open({ node: NODE_VIEWER });
    await dialog.addScope("Node (all orgs)");
    await tick("View and download files and backups");
    await until(() => expect(dialog.button("Add to token")?.disabled).toBe(false));
    await act(async () => dialog.button("Add to token")?.click());
    expect(ticked("View node health, logs and activity")).toBe("true");
    expect(ticked("View and download files and backups")).toBe("true");
    expect(
      document.body.querySelectorAll('[aria-label="Scopes on this token"] button[aria-pressed]'),
    ).toHaveLength(2);
    await dialog.named("laptop");
    const minted = await dialog.create();
    expect(minted?.["grants"]).toEqual(
      expect.arrayContaining([
        { scope: "node", permission: "node.read" },
        { scope: "node", permission: "files.read" },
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
    owner = false,
  }: {
    /** The person may give anything, not just what `HELD` says. */
    readonly owner?: boolean;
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
            // As the node decides an edit: what the token holds already is not given again.
            const added = check.targets.grants?.filter(
              (grant) =>
                !token.grants.some(
                  (each) =>
                    each.scope === grant.scope &&
                    ("roleId" in each
                      ? each.roleId === grant.roleId
                      : each.permission === grant.permission),
                ),
            );
            return added
              ?.flatMap((grant) => permissionsIn(grant, listed))
              .some((permission) => !owner && above(permission, false)) === true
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
      scope,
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
    followsOwner: false,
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
      token: tokenWith([OPERATOR, { scope: `project:${PROJECT}`, permission: "files.read" }]),
    });
    await dialog.scope("xpdustry › games");
    await tick("View console and logs");
    expect(await dialog.save()).toEqual({
      grants: [
        OPERATOR,
        { scope: `project:${PROJECT}`, permission: "files.read" },
        { scope: `project:${PROJECT}`, permission: "console.read" },
      ],
    });
    await act(async () => dialog.root.unmount());
  });

  it("keeps a role and the permissions beside it, adding one beside the role", async () => {
    const beside = { scope: `org:${ORG}`, permission: "settings.write" } as const;
    const dialog = await openEdit({ token: tokenWith([OPERATOR, beside]) });
    await until(() => expect(dialog.roleLabel()).toBe("Operator + Edit settings"));
    await unfold();
    expect(ticked("Edit settings")).toBe("true");
    await tick("Manage ports and domains");
    expect(dialog.roleLabel()).toBe("Operator + Edit settings +1");
    expect(rowText()).toContain("Operator + Edit settings +1");
    expect(dialog.note()).toBeNull();
    expect(await dialog.save()).toEqual({
      grants: [OPERATOR, beside, { scope: `org:${ORG}`, permission: "network.manage" }],
    });
    await act(async () => dialog.root.unmount());
  });

  it("marks nothing the token keeps as not the owner's to give, and sends it back as stored", async () => {
    // The owner has lost running commands since: of an edit, the node takes only what it adds.
    const exec = { scope: `org:${ORG}`, permission: "console.exec" } as const;
    const dialog = await openEdit({ token: tokenWith([exec]) });
    await tick("Manage ports and domains");
    const run = () => permissionRow("Run commands in the container");
    expect(ticked("Run commands in the container")).toBe("true");
    expect(run()?.textContent).not.toContain("Not yours to give");
    expect(permissionRow("Reveal and edit stored secrets")?.textContent).not.toContain(
      "Not yours to give",
    );
    // What it would add is still marked.
    await until(() =>
      expect(permissionRow("Delete servers")?.textContent).toContain("Not yours to give"),
    );
    expect(await dialog.save()).toEqual({
      grants: [exec, { scope: `org:${ORG}`, permission: "network.manage" }],
    });
    await act(async () => dialog.root.unmount());
  });

  it("drops the permissions held beside a role when the role is picked again", async () => {
    const beside = { scope: `org:${ORG}`, permission: "settings.write" } as const;
    const dialog = await openEdit({ token: tokenWith([OPERATOR, beside]) });
    await until(() => expect(dialog.roleLabel()).toBe("Operator + Edit settings"));
    await dialog.pickRole("Operator");
    expect(dialog.roleLabel()).toBe("Operator");
    await unfold();
    expect(ticked("Edit settings")).toBe("false");
    expect(await dialog.save()).toEqual({ grants: [OPERATOR] });
    await act(async () => dialog.root.unmount());
  });

  it("shows a custom role as it is now when it changes under the open form", async () => {
    const custom = { scope: `org:${ORG}`, roleId: CUSTOM_ROLE };
    const dialog = await openEdit({
      token: tokenWith([custom]),
      roles: [EARLIER_DEPLOYER],
    });
    await unfold();
    await until(() => expect(ticked("View settings and builds")).toBe("true"));
    expect(ticked("Edit settings")).toBe("false");
    await dialog.relist([DEPLOYER]);
    await until(() => expect(ticked("Edit settings")).toBe("true"));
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
        "Custom role permissions are unavailable. The token keeps the role and any permissions you add here.",
      ),
    );
    await tick("View console and logs");
    expect(await dialog.save()).toEqual({
      grants: [custom, { scope: `org:${ORG}`, permission: "console.read" }],
    });
    await act(async () => dialog.root.unmount());
  });

  it("tells a custom role's later changes stop reaching a scope set by hand", async () => {
    const custom = { scope: `org:${ORG}`, roleId: CUSTOM_ROLE };
    const dialog = await openEdit({ token: tokenWith([custom]), roles: [DEPLOYER] });
    await until(() => expect(dialog.roleLabel()).toBe("Deployer"));
    await tick("Edit files and create backups");
    expect(dialog.note()).toBe("Changes to Deployer no longer affect this scope.");
    await act(async () => dialog.root.unmount());
  });

  it("sets a scope by hand when a permission goes below its role, and says so", async () => {
    const dialog = await openEdit({ token: tokenWith([OPERATOR]) });
    await until(() => expect(dialog.roleLabel()).toBe("Operator"));
    await tick("Edit files and create backups");
    expect(dialog.roleLabel()).toBe("Follow a role…");
    // Built-in roles never change, so there is nothing later for the scope to miss.
    expect(dialog.note()).toBe("No longer following Operator.");
    expect(await dialog.save()).toEqual({
      grants: [
        { scope: `org:${ORG}`, permission: "console.read" },
        { scope: `org:${ORG}`, permission: "console.send" },
        { scope: `org:${ORG}`, permission: "power.control" },
        { scope: `org:${ORG}`, permission: "power.update" },
        { scope: `org:${ORG}`, permission: "files.read" },
        { scope: `org:${ORG}`, permission: "settings.read" },
        { scope: `org:${ORG}`, permission: "members.read" },
      ],
    });
    await act(async () => dialog.root.unmount());
  });

  it("takes away on untick all a tick brought, on each place, and nothing the token held", async () => {
    // Editing files is stored alone, though it brings reading them: it stays stored alone.
    const before: Schemas["AgentToken"]["grants"] = [
      { scope: `org:${ORG}`, permission: "files.write" },
      { scope: `project:${PROJECT}`, roleId: BuiltInRoles.VIEWER_ROLE_ID },
    ];
    const dialog = await openEdit({ token: tokenWith(before), owner: true });
    const run = "Run commands in the container";
    await tick(run);
    expect(ticked("Send console commands")).toBe("true");
    await dialog.scope("xpdustry › games");
    await tick(run);
    // What came along on each place is still known on coming back to it.
    await dialog.scope("xpdustry");
    await tick(run);
    expect(ticked("Send console commands")).toBe("false");
    expect(ticked("Edit settings")).toBe("false");
    expect(ticked("Edit files and create backups")).toBe("true");
    await dialog.scope("xpdustry › games");
    await tick(run);
    expect(dialog.roleLabel()).toBe("Viewer");
    expect(dialog.status()).toContain("Nothing changed yet.");
    await tick("Start, stop, restart and resolve alerts");
    expect(await dialog.save()).toEqual({
      grants: [...before, { scope: `project:${PROJECT}`, permission: "power.control" }],
    });
    await act(async () => dialog.root.unmount());
  });

  it("offers and counts on a server only what works there, whatever the role followed gives", async () => {
    const unit = { scope: "unit:unt_01kbx6z1yq8wqz3y3m2v9n4t5d" };
    const dialog = await openEdit({
      token: tokenWith([{ ...unit, roleId: BuiltInRoles.OWNER_ROLE_ID }]),
      owner: true,
    });
    await unfold();
    expect(ticked("Delete servers")).toBe("true");
    for (const label of [
      "Create and delete projects",
      "Manage organisation settings, integrations and backup policies",
      "Create and edit roles",
      "Create servers from recipes",
      "Run custom images and Git builds",
      "Delete volumes",
    ]) {
      expect(permissionRow(label)).toBeUndefined();
    }
    const [held, total] =
      /(\d+) of (\d+) permissions/u.exec(document.body.textContent ?? "")?.slice(1) ?? [];
    expect(held).toBe(total);
    // Set by hand, the place holds none of what the role gave and does nothing there.
    await tick("Delete servers");
    const saved = await dialog.save();
    expect(JSON.stringify(saved)).toContain("network.manage");
    expect(JSON.stringify(saved)).not.toMatch(
      /servers\.custom|projects\.manage|org\.manage|roles\.manage|servers\.create|volumes\.delete/u,
    );
    await act(async () => dialog.root.unmount());
  });

  it("shows a place held by its floor alone as seen, and drops the floor once anything else brings it", async () => {
    const dialog = await openEdit({
      token: tokenWith([{ scope: `org:${ORG}`, permission: "status.read" }]),
    });
    await until(() => expect(rowText()).toContain("Sees this place"));
    expect(rowText()).not.toContain("No permissions yet");
    await unfold();
    expect(ticked("View status, usage and addresses")).toBe("true");
    expect(locked("View status, usage and addresses")).toBe(false);
    await tick("View console and logs");
    expect(ticked("View status, usage and addresses")).toBe("true");
    expect(locked("View status, usage and addresses")).toBe(true);
    expect(permissionRow("View status, usage and addresses")?.textContent).toContain(
      "Comes with any access here",
    );
    expect(await dialog.save()).toEqual({
      grants: [{ scope: `org:${ORG}`, permission: "console.read" }],
    });
    await act(async () => dialog.root.unmount());
  });

  it("keeps a permission granted beside a custom role that gives it too, while another is added", async () => {
    const custom = { scope: `org:${ORG}`, roleId: CUSTOM_ROLE };
    const forward = { scope: `org:${ORG}`, permission: "network.forward" } as const;
    const forwarder = role(CUSTOM_ROLE, "Deployer", ["console.read", "network.forward"]);
    const dialog = await openEdit({ token: tokenWith([custom, forward]), roles: [forwarder] });
    await until(() => expect(dialog.roleLabel()).toBe("Deployer"));
    await tick("Start, stop, restart and resolve alerts");
    expect(await dialog.save()).toEqual({
      grants: [custom, forward, { scope: `org:${ORG}`, permission: "power.control" }],
    });
    await act(async () => dialog.root.unmount());
  });

  it("keeps a role it cannot read while a permission changes beside it, and replaces it with a picked one", async () => {
    const custom = { scope: `org:${ORG}`, roleId: CUSTOM_ROLE };
    const files = { scope: `org:${ORG}`, permission: "files.read" } as const;
    const dialog = await openEdit({ token: tokenWith([custom, files]), canListRoles: false });
    await until(() => expect(rowText()).toContain("Custom role"));
    await tick("View console and logs");
    expect(rowText()).toContain("Custom role");
    await dialog.pickRole("Viewer");
    expect(rowText()).not.toContain("Custom role");
    expect(dialog.note()).toBeNull();
    expect(await dialog.save()).toEqual({
      grants: [{ scope: `org:${ORG}`, roleId: BuiltInRoles.VIEWER_ROLE_ID }],
    });
    await act(async () => dialog.root.unmount());
  });

  it("shows a readable custom role's permissions and stores a picked role as the role", async () => {
    const token: Schemas["AgentToken"] = {
      id: TOKEN,
      name: "deploy-bot",
      ownerId: ME.person.id,
      grants: [{ scope: `org:${ORG}`, roleId: CUSTOM_ROLE }],
      followsOwner: false,
      createdAt: "2026-12-01T00:00:00.000Z",
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: null,
    };
    const dialog = await openEdit({
      token,
      roles: [DEPLOYER],
    });
    await unfold();
    await until(() => expect(ticked("Edit settings")).toBe("true"));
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
      followsOwner: false,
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
      grants: [OPERATOR, { scope: `org:${ORG}`, permission: "org.manage" }],
      followsOwner: false,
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
    const custom = { scope: `org:${ORG}`, roleId: CUSTOM_ROLE };
    const dialog = await openEdit({
      token: tokenWith([custom]),
      roles: [EARLIER_DEPLOYER],
    });
    await unfold();
    await until(() => expect(ticked("View settings and builds")).toBe("true"));
    await dialog.relist([DEPLOYER], false);
    await until(() =>
      expect(dialog.note()).toBe(
        "Custom role permissions are unavailable. The token keeps the role and any permissions you add here.",
      ),
    );
    // What the role gives is not known, so none of it is shown as held.
    expect(ticked("View settings and builds")).toBe("false");
    // A scope on a role it cannot read is not empty.
    const reach = document.body.querySelector(
      '[aria-label="Scopes on this token"] button span + span',
    );
    expect(reach?.textContent).toBe("Custom role");
    expect(reach?.className).not.toContain("italic");
    await tick("View console and logs");
    await until(() =>
      expect(dialog.status()).toContain("2 permissions and 1 unreadable role on 1 scope."),
    );
    expect(await dialog.save()).toEqual({
      grants: [custom, { scope: `org:${ORG}`, permission: "console.read" }],
    });
    await act(async () => dialog.root.unmount());
  });

  it("stops showing a node role as it was once the node's list can no longer be read", async () => {
    const watcher = { scope: "node", roleId: WATCHER.id };
    const dialog = await openEdit({
      token: tokenWith([watcher]),
      roles: [WATCHER],
      node: NODE_VIEWER,
    });
    await unfold();
    await until(() => expect(ticked("View node health, logs and activity")).toBe("true"));
    await dialog.relist(
      [{ ...WATCHER, permissions: [...WATCHER.permissions, "node.recipes"] }],
      false,
    );
    await until(() =>
      expect(dialog.note()).toBe(
        "Custom role permissions are unavailable. The token keeps the role and any permissions you add here.",
      ),
    );
    expect(ticked("View node health, logs and activity")).toBe("false");
    await act(async () => dialog.root.unmount());
  });

  it("names a role unreadable from the start in its scope's pane, and sends it back on save", async () => {
    const custom = { scope: `org:${ORG}`, roleId: CUSTOM_ROLE };
    const files = { scope: `org:${ORG}`, permission: "files.read" } as const;
    const dialog = await openEdit({ token: tokenWith([custom, files]), canListRoles: false });
    await until(() =>
      expect(dialog.note()).toBe(
        "Custom role permissions are unavailable. The token keeps the role and any permissions you add here.",
      ),
    );
    await tick("View console and logs");
    // No number of permissions is claimed for the role: only those held beside it are counted.
    await until(() =>
      expect(dialog.status()).toContain("3 permissions and 1 unreadable role on 1 scope."),
    );
    expect(await dialog.save()).toEqual({
      grants: [custom, files, { scope: `org:${ORG}`, permission: "console.read" }],
    });
    await act(async () => dialog.root.unmount());
  });

  it("shows a role that becomes readable under the open form as it is", async () => {
    const custom = { scope: `org:${ORG}`, roleId: CUSTOM_ROLE };
    const network = { scope: `org:${ORG}`, permission: "network.manage" } as const;
    const dialog = await openEdit({
      token: tokenWith([custom, network]),
      roles: [DEPLOYER],
      canListRoles: false,
    });
    await until(() => expect(dialog.note()).toContain("permissions are unavailable"));
    await dialog.relist([DEPLOYER]);
    const label = "Deployer + Manage ports and domains";
    await until(() => expect(dialog.roleLabel()).toBe(label));
    expect(dialog.note()).toBeNull();
    await unfold();
    expect(ticked("Edit settings")).toBe("true");
    expect(rowText()).toContain(label);
    await act(async () => dialog.root.unmount());
  });

  it("sends back a role it cannot read when another permission changes", async () => {
    const custom = { scope: `org:${ORG}`, roleId: CUSTOM_ROLE };
    const files = { scope: `project:${PROJECT}`, permission: "files.read" } as const;
    const dialog = await openEdit({ token: tokenWith([custom, files]), canListRoles: false });
    await dialog.scope("xpdustry › games");
    await tick("View console and logs");
    const saved = await dialog.save();
    expect(saved).toEqual({
      grants: [custom, files, { scope: `project:${PROJECT}`, permission: "console.read" }],
    });
    await act(async () => dialog.root.unmount());
  });

  it("does not promise the token keeps a role picked here that can no longer be read", async () => {
    const dialog = await openEdit({ token: tokenWith([OPERATOR]), roles: [DEPLOYER] });
    await until(() => expect(dialog.roleLabel()).toBe("Operator"));
    await dialog.pickRole("Deployer");
    await dialog.relist([]);
    await until(() => expect(dialog.note()).toBe("Custom role permissions are unavailable."));
    // The select must not put back the role it opened with when the picked one leaves its list.
    expect(rowText()).toContain("Custom role");
    // The footer does not call it kept either.
    expect(dialog.status()).toContain("1 unreadable role on 1 scope.");
    expect(await dialog.save()).toEqual({ grants: [{ scope: `org:${ORG}`, roleId: CUSTOM_ROLE }] });
    await act(async () => dialog.root.unmount());
  });

  it("keeps every permission held beside a role in sight, and drops them when the role is picked again", async () => {
    const dialog = await openEdit({
      token: tokenWith([
        OPERATOR,
        { scope: `org:${ORG}`, permission: "settings.write" },
        { scope: `org:${ORG}`, permission: "network.forward" },
      ]),
    });
    const label = "Operator + Edit settings +1";
    await until(() => expect(dialog.roleLabel()).toBe(label));
    expect(rowText()).toContain(label);
    await dialog.pickRole("Operator");
    expect(dialog.roleLabel()).toBe("Operator");
    expect(await dialog.save()).toEqual({ grants: [OPERATOR] });
    await act(async () => dialog.root.unmount());
  });

  it("keeps the open form and its edits while a project appears elsewhere", async () => {
    // With a kept role, the form used to close while the directory read the new project.
    const custom = { scope: `org:${ORG}`, roleId: CUSTOM_ROLE };
    const files = { scope: `org:${ORG}`, permission: "files.read" } as const;
    const dialog = await openEdit({ token: tokenWith([custom, files]), canListRoles: false });
    await tick("View console and logs");
    const release = await dialog.addProject();
    await delivered();
    expect(document.body.textContent).not.toContain("Loading permissions");
    expect(ticked("View console and logs")).toBe("true");
    await release();
    expect(ticked("View console and logs")).toBe("true");
    await act(async () => dialog.root.unmount());
  });
});
