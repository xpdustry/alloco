import { BuiltInRoles } from "@alloco/contract/pure";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { json, until } from "../test/dom.ts";
import { ADA as ME } from "../test/fixtures.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { InviteDialog, InvitesCard } from "./Invites.tsx";
import { MembersTab } from "./MembersTab.tsx";

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5a";
const P1 = "prj_01kbx6z1yq8wqz3y3m2v9n4t51";
const P2 = "prj_01kbx6z1yq8wqz3y3m2v9n4t52";
const U1 = "uni_01kbx6z1yq8wqz3y3m2v9n4t51";
const U2 = "uni_01kbx6z1yq8wqz3y3m2v9n4t52";

const FUTURE_EXPIRY = "2099-03-13T09:00:00Z";

const DEFAULT_ROLES: ReadonlyArray<Schemas["Role"]> = BuiltInRoles.TENANT_ROLES.map((role) => ({
  id: role.id,
  organisationId: ORG,
  name: role.name,
  builtIn: true,
  revision: 1,
  holders: 0,
  permissions: [...role.permissions],
}));

const isDisabled = (button: HTMLButtonElement | undefined) =>
  button === undefined || button.disabled || button.getAttribute("aria-disabled") === "true";

interface Check {
  readonly action: string;
  readonly targets: {
    readonly scope?: string;
    readonly role?: string;
    readonly org?: string;
    readonly resource?: string;
  };
}

interface FixtureOptions {
  readonly unavailable?: (project: string) => boolean;
  readonly projects?: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly units?: Readonly<
    Record<string, ReadonlyArray<{ readonly id: string; readonly name: string }>>
  >;
  readonly invites?: ReadonlyArray<Schemas["Invite"]>;
  readonly decide?: (check: Check) => Schemas["CapabilityDecision"];
}

const allow = (): Schemas["CapabilityDecision"] => ({
  status: "allow",
  reason: null,
  missing: [],
  extendUrl: null,
});

const deny = (reason: string): Schemas["CapabilityDecision"] => ({
  status: "deny",
  reason,
  missing: [],
  extendUrl: null,
});

const DEFAULT_PROJECTS = [
  { id: P1, name: "Alpha" },
  { id: P2, name: "Beta" },
];

const DEFAULT_UNITS: Readonly<
  Record<string, ReadonlyArray<{ readonly id: string; readonly name: string }>>
> = {
  [P1]: [{ id: U1, name: "Lobby" }],
  [P2]: [{ id: U2, name: "Survival" }],
};

const mount = async (ui: ReactNode, options: FixtureOptions = {}) => {
  const projects = options.projects ?? DEFAULT_PROJECTS;
  const units = options.units ?? DEFAULT_UNITS;
  const invites = options.invites ?? [];
  const decide = options.decide ?? allow;
  const createdPayloads: Array<Record<string, unknown>> = [];
  const unitById = new Map<
    string,
    { readonly id: string; readonly name: string; readonly projectId: string }
  >();
  for (const [projectId, list] of Object.entries(units)) {
    for (const unit of list) unitById.set(unit.id, { ...unit, projectId });
  }
  vi.stubGlobal("fetch", async (request: Request) => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/v1/checks") {
      const body: { readonly checks: ReadonlyArray<Check> } = await request.json();
      return json({ cursor: "c1", decisions: body.checks.map(decide) });
    }
    if (path === `/v1/orgs/${ORG}/projects`) {
      return json({
        cursor: "c1",
        projects: projects.map((project) => ({ ...project, organisationId: ORG })),
      });
    }
    if (path.startsWith("/v1/projects/") && path.endsWith("/units")) {
      const projectId = path.slice("/v1/projects/".length, -"/units".length);
      if (options.unavailable?.(projectId)) return json({ title: "Unavailable", status: 503 }, 503);
      return json({
        cursor: "c1",
        units: (units[projectId] ?? []).map((unit) => ({ ...unit, projectId })),
      });
    }
    if (path.startsWith("/v1/units/")) {
      const unitId = path.slice("/v1/units/".length);
      const found = unitById.get(unitId);
      if (found === undefined) return json({ title: "Not found", status: 404 }, 404);
      return json({ cursor: "c1", unit: found });
    }
    if (path === `/v1/orgs/${ORG}/roles`) {
      return json({ cursor: "c1", roles: DEFAULT_ROLES });
    }
    if (path === `/v1/orgs/${ORG}/invites`) {
      return json({ cursor: "c1", invites });
    }
    if (path === "/v1/memberships") {
      return json({ cursor: "c1", memberships: [], roles: [], places: [] });
    }
    if (path === "/v1/invites" && request.method === "POST") {
      const body: {
        readonly scope: string;
        readonly roleId: string;
        readonly additionalScopes?: ReadonlyArray<string>;
      } = await request.json();
      createdPayloads.push(body);
      return json(
        {
          code: "inv_code_test_123",
          invite: {
            id: "inv_01kbx6z1yq8wqz3y3m2v9n4t5a",
            organisationId: ORG,
            roleId: body.roleId,
            scope: body.scope,
            ...(body.additionalScopes === undefined
              ? {}
              : { additionalScopes: body.additionalScopes }),
            createdBy: ME.person.id,
            createdAt: "2026-03-06T09:00:00Z",
            expiresAt: FUTURE_EXPIRY,
            state: "pending",
          },
        },
        201,
      );
    }
    return json({ title: "Not found", status: 404 }, 404);
  });

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <TooltipProvider>
          <MeContext value={ME}>{ui}</MeContext>
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  const button = (name: string) =>
    [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
      (each) => each.textContent?.trim() === name,
    );
  const checkbox = (label: string) =>
    document.body.querySelector<HTMLElement>(`[role="checkbox"][aria-label="${label}"]`);
  return {
    host,
    button,
    checkbox,
    createdPayloads,
    unmount: () => act(async () => root.unmount()),
  };
};

describe("multi-scope invites UI", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("preserves single-scope org invites without additionalScopes", async () => {
    const view = await mount(<InviteDialog home={ORG} onClose={() => undefined} />);
    await until(() => expect(isDisabled(view.button("Create invite link"))).toBe(false));
    await act(async () => view.button("Create invite link")?.click());
    await until(() => expect(view.createdPayloads).toHaveLength(1));

    expect(view.createdPayloads[0]).toEqual({
      scope: `org:${ORG}`,
      roleId: BuiltInRoles.VIEWER_ROLE_ID,
    });
    expect("additionalScopes" in (view.createdPayloads[0] ?? {})).toBe(false);
    expect(document.body.textContent).toContain("Invite link created");
    expect(document.body.textContent).toContain("Viewer");
    expect(document.body.textContent).toContain("the entire organisation");
    await view.unmount();
  });

  it("retries a missing server list instead of silently omitting that project’s servers", async () => {
    let down = true;
    const view = await mount(<InviteDialog home={ORG} onClose={() => undefined} />, {
      unavailable: (project) => down && project === P2,
    });
    await until(() => expect(view.button("Projects & servers")).toBeDefined());
    await act(async () => view.button("Projects & servers")?.click());
    await until(() => expect(view.button("Try again")).toBeDefined());
    expect(document.body.textContent).toContain("Could not load projects and servers");
    down = false;
    await act(async () => view.button("Try again")?.click());
    await until(() => expect(view.checkbox("Beta › Survival")).not.toBeNull());
    await view.unmount();
  });

  it("creates multi-scope project/server invites, never escalates when cleared, and shows all scopes on created link", async () => {
    const view = await mount(<InviteDialog home={ORG} onClose={() => undefined} />);
    await until(() => expect(view.button("Projects & servers")).toBeDefined());
    await act(async () => view.button("Projects & servers")?.click());

    // Starts empty without silently escalating to entire organisation.
    await until(() => expect(view.checkbox("Alpha")).not.toBeNull());
    expect(isDisabled(view.button("Create invite link"))).toBe(true);

    // Select a project and a server in another project.
    await act(async () => view.checkbox("Alpha")?.click());
    await act(async () => view.checkbox("Beta › Survival")?.click());
    await until(() => expect(isDisabled(view.button("Create invite link"))).toBe(false));

    // Unchecking all stays in Projects & servers mode and keeps submit disabled.
    await act(async () => view.checkbox("Alpha")?.click());
    await act(async () => view.checkbox("Beta › Survival")?.click());
    expect(isDisabled(view.button("Create invite link"))).toBe(true);
    expect(view.button("Projects & servers")?.getAttribute("aria-pressed")).toBe("true");

    // Re-select and submit.
    await act(async () => view.checkbox("Alpha")?.click());
    await act(async () => view.checkbox("Beta › Survival")?.click());
    await until(() => expect(isDisabled(view.button("Create invite link"))).toBe(false));
    await act(async () => view.button("Create invite link")?.click());
    await until(() => expect(view.createdPayloads).toHaveLength(1));

    expect(view.createdPayloads[0]).toEqual({
      scope: `project:${P1}`,
      additionalScopes: [`unit:${U2}`],
      roleId: BuiltInRoles.VIEWER_ROLE_ID,
    });
    // Created dialog displays all affected scopes with readable names.
    await until(() => expect(document.body.textContent).toContain("Invite link created"));
    const scopes = () => document.body.querySelector('[aria-label="Affected scopes"]')?.textContent;
    // A server's name is read once the link is there.
    await until(() => expect(scopes()).toContain("Beta › Survival"));
    expect(scopes()).toContain("Alpha");
    await view.unmount();
  });

  it("toggles a scope once from anywhere on its row", async () => {
    const view = await mount(<InviteDialog home={ORG} onClose={() => undefined} />);
    await until(() => expect(view.button("Projects & servers")).toBeDefined());
    await act(async () => view.button("Projects & servers")?.click());
    await until(() => expect(view.checkbox("Alpha")).not.toBeNull());
    const row = [...document.body.querySelectorAll("label")].find(
      (each) => each.textContent?.trim() === "Alpha",
    );

    // The label stretches over the row, and the box above it still toggles once by itself.
    await act(async () => row?.click());
    expect(view.checkbox("Alpha")?.getAttribute("aria-checked")).toBe("true");
    await act(async () => view.checkbox("Alpha")?.click());
    expect(view.checkbox("Alpha")?.getAttribute("aria-checked")).toBe("false");
    await view.unmount();
  });

  it("gates submission when any selected scope is denied for the role", async () => {
    const view = await mount(<InviteDialog home={ORG} onClose={() => undefined} />, {
      decide: (check) =>
        check.action === "invite.create" && check.targets.scope === `project:${P2}`
          ? deny("Requires Invite, change and remove members on Beta.")
          : allow(),
    });
    await until(() => expect(view.button("Projects & servers")).toBeDefined());
    await act(async () => view.button("Projects & servers")?.click());
    await until(() => expect(view.checkbox("Alpha")).not.toBeNull());

    await act(async () => view.checkbox("Alpha")?.click());
    await until(() => expect(isDisabled(view.button("Create invite link"))).toBe(false));

    // Adding a denied scope blocks submission and names the denied scope.
    await act(async () => view.checkbox("Beta")?.click());
    await until(() =>
      expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
        "Beta: Requires Invite, change and remove members on Beta.",
      ),
    );
    expect(isDisabled(view.button("Create invite link"))).toBe(true);
    expect(view.createdPayloads).toHaveLength(0);
    await view.unmount();
  });

  it("opens in Projects & servers with Entire organisation disabled for a project-only owner and enables MembersTab Invite", async () => {
    const decide = (check: Check) => {
      if (check.action === "invite.create") {
        return check.targets.scope === `project:${P1}` || check.targets.scope === `project:${P2}`
          ? allow()
          : deny("Requires Invite, change and remove members on this organisation.");
      }
      return allow();
    };
    const tab = await mount(<MembersTab org={ORG} me={ME} role={null} />, { decide });
    await until(() => expect(isDisabled(tab.button("Invite"))).toBe(false));
    await act(async () => tab.button("Invite")?.click());
    await until(() => expect(tab.checkbox("Alpha")).not.toBeNull());

    expect(isDisabled(tab.button("Entire organisation"))).toBe(true);
    expect(tab.button("Projects & servers")?.getAttribute("aria-pressed")).toBe("true");
    await tab.unmount();
  });

  it("enforces the 20-scope cap (1 primary + 19 additional)", async () => {
    const twentyOneProjects = Array.from({ length: 21 }, (_, index) => ({
      id: `prj_01kbx6z1yq8wqz3y3m2v9n4${String(index).padStart(2, "0")}`,
      name: `Project ${String(index + 1).padStart(2, "0")}`,
    }));
    const view = await mount(<InviteDialog home={ORG} onClose={() => undefined} />, {
      projects: twentyOneProjects,
      units: {},
    });
    await until(() => expect(view.button("Projects & servers")).toBeDefined());
    await act(async () => view.button("Projects & servers")?.click());
    await until(() => expect(view.checkbox("Project 01")).not.toBeNull());

    for (let index = 1; index <= 20; index += 1) {
      const label = `Project ${String(index).padStart(2, "0")}`;
      await act(async () => view.checkbox(label)?.click());
    }
    expect(document.body.textContent).toContain("20 of 20 selected (limit reached)");
    expect(view.checkbox("Project 21")?.getAttribute("aria-disabled")).toBe("true");
    await view.unmount();
  });

  it("keeps project and server entry points strictly scoped to fixedScope", async () => {
    const view = await mount(
      <InviteDialog home={ORG} fixedScope={`unit:${U1}`} onClose={() => undefined} />,
    );
    await until(() => expect(isDisabled(view.button("Create invite link"))).toBe(false));
    expect(view.button("Projects & servers")).toBeUndefined();
    expect(view.button("Entire organisation")).toBeUndefined();

    await act(async () => view.button("Create invite link")?.click());
    await until(() => expect(view.createdPayloads).toHaveLength(1));
    expect(view.createdPayloads[0]).toEqual({
      scope: `unit:${U1}`,
      roleId: BuiltInRoles.VIEWER_ROLE_ID,
    });
    expect("additionalScopes" in (view.createdPayloads[0] ?? {})).toBe(false);
    await view.unmount();
  });

  it("previews for Owner on a server only what works there, counted out of that", async () => {
    const view = await mount(
      <InviteDialog home={ORG} fixedScope={`unit:${U1}`} onClose={() => undefined} />,
    );
    const pick = async (selector: string, text: string) => {
      const found = [...document.body.querySelectorAll<HTMLElement>(selector)].find((each) =>
        each.textContent?.trim().startsWith(text),
      );
      if (found === undefined) throw new Error(`no ${text}`);
      await act(async () => found.click());
    };
    await pick("button[aria-haspopup=listbox]", "Viewer");
    await until(() => expect(document.body.querySelector("[role=option]")).not.toBeNull());
    await pick("[role=option]", "Owner");
    await pick("button", "Permissions");
    const groups = () =>
      [
        ...document.body.querySelectorAll(
          '[aria-label="Permissions this role gives"] [aria-level]',
        ),
      ].map((row) => row.getAttribute("aria-label") ?? row.textContent);
    await until(() => expect(groups()).toContain("Console, 3 of 3"));
    // Creating servers and projects, and renaming the organisation, are not a server's.
    expect(groups()).toContain("Servers and projects, 2 of 2");
    expect(groups()).toContain("Access, 3 of 3");
    expect(groups()).toContain("Backups and volumes, 2 of 2");
    expect(groups().join()).not.toContain("Node,");
    await view.unmount();
  });

  it("shows all affected scopes in active invites and matches additionalScopes on project/server tabs", async () => {
    const multi: Schemas["Invite"] = {
      id: "inv_01kbx6z1yq8wqz3y3m2v9n4t5m",
      organisationId: ORG,
      roleId: BuiltInRoles.OPERATOR_ROLE_ID,
      scope: `project:${P1}`,
      additionalScopes: [`project:${P2}`, `unit:${U1}`],
      createdBy: ME.person.id,
      createdAt: "2026-03-06T09:00:00Z",
      expiresAt: FUTURE_EXPIRY,
      state: "pending",
    };

    // Org list shows all three readable scope names.
    const orgCard = await mount(<InvitesCard home={ORG} />, { invites: [multi] });
    await until(() => expect(orgCard.host.textContent).toContain("Alpha › Lobby"));
    expect(orgCard.host.textContent).toContain("Operator");
    expect(orgCard.host.textContent).toContain("on 3 scopes");
    expect(orgCard.host.textContent).toContain("Alpha");
    expect(orgCard.host.textContent).toContain("Beta");
    await orgCard.unmount();

    // Server Access tab for U1 (in additionalScopes!) still shows the pending invite and all its scopes.
    const serverCard = await mount(<InvitesCard home={ORG} scope={`unit:${U1}`} />, {
      invites: [multi],
    });
    await until(() => expect(serverCard.host.textContent).toContain("Pending server invites"));
    await until(() => expect(serverCard.host.textContent).toContain("Alpha › Lobby"));
    expect(serverCard.host.textContent).toContain("Alpha");
    expect(serverCard.host.textContent).toContain("Beta");
    await serverCard.unmount();

    // Unrelated server U2 does not show the invite.
    const otherCard = await mount(<InvitesCard home={ORG} scope={`unit:${U2}`} />, {
      invites: [multi],
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(otherCard.host.textContent).not.toContain("Operator");
    await otherCard.unmount();
  });
});
