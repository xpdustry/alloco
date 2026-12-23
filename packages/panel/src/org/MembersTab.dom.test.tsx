import { BuiltInRoles, Permissions } from "@alloco/contract/pure";
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { answerChecks, json, press, rooted, unmountRoots, until } from "../test/dom.ts";
import { ADA, listedPlace } from "../test/fixtures.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { AccessTab } from "./AccessTab.tsx";
import { MembersTab } from "./MembersTab.tsx";

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5a";
const GAMES = "prj_01kbx6z1yq8wqz3y3m2v9n4t51";
const PAPER = "unt_01kbx6z1yq8wqz3y3m2v9n4t51";

/** Reads the node's accounts, as adding an existing one to the organisation takes. */
const ME: Schemas["Me"] = { ...ADA, node: ["members.read"] };

const ROLES = BuiltInRoles.TENANT_ROLES.map((role) => ({
  id: role.id,
  name: role.name,
  permissions: [...Permissions.sorted(Permissions.closed(role.permissions))],
  builtIn: true,
}));

const grant = (username: string, scope: string, roleId: string): Schemas["Membership"] => ({
  id: `mem_${username}`,
  person: { id: `per_${username}`, username, disabled: false },
  scope,
  roleId,
  createdAt: "2026-03-01T10:00:00Z",
});

const LIST: Schemas["MembershipList"] = {
  cursor: "c1",
  roles: ROLES,
  places: [
    listedPlace(`org:${ORG}`, ["Acme"]),
    listedPlace(`project:${GAMES}`, ["Acme", "games"], { org: ORG }),
    listedPlace(`unit:${PAPER}`, ["Acme", "games", "paper"], { org: ORG, project: GAMES }),
  ],
  memberships: [
    grant("ada", `org:${ORG}`, BuiltInRoles.OWNER_ROLE_ID),
    grant("bea", `project:${GAMES}`, BuiltInRoles.VIEWER_ROLE_ID),
    grant("cid", `unit:${PAPER}`, BuiltInRoles.OPERATOR_ROLE_ID),
  ],
};

/**
 * `listsRoles`: whoever looks may list the organisation's roles, or manages only a part of it.
 * `refuses`: what else the node refuses them, as handing out more than they hold.
 */
const node = ({
  list = LIST,
  listsRoles = true,
  refuses = (_check: Schemas["Check"]): boolean => false,
} = {}) => {
  const sent: Array<string> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (request.method !== "GET" && path !== "/v1/checks") sent.push(`${request.method} ${path}`);
    if (path === "/v1/checks") {
      return answerChecks(
        request,
        (check) => (listsRoles || check.action !== "role.list") && !refuses(check),
      );
    }
    if (path === "/v1/memberships") return json(list);
    if (path.startsWith("/v1/memberships/") && request.method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    if (path === `/v1/orgs/${ORG}/roles`) {
      return json({
        cursor: "c1",
        roles: ROLES.map((role) => ({ ...role, organisationId: ORG, revision: 1, holders: 1 })),
      });
    }
    if (path === `/v1/orgs/${ORG}/invites`) return json({ cursor: "c1", invites: [] });
    if (path === `/v1/orgs/${ORG}/projects`) {
      return json({
        cursor: "c1",
        projects: [
          {
            id: GAMES,
            organisationId: ORG,
            name: "games",
            subnet: "10.42.1.0/24",
            revision: 1,
            createdAt: "2026-03-01T10:00:00Z",
          },
        ],
      });
    }
    if (path === "/v1/people") {
      return json({
        cursor: "c1",
        people: ["dot", "bea"].map((username) => ({
          id: `per_${username}`,
          username,
          disabled: false,
          createdAt: "2026-03-01T10:00:00Z",
          activeSessionCount: 0,
          nodeMembership: null,
        })),
      });
    }
    return json({ title: "Service unavailable", status: 503 }, 503);
  });
  return sent;
};

const mount = async (role: string | null = null) => {
  const sent = node();
  const host = document.body.appendChild(document.createElement("div"));
  await act(async () =>
    rooted(host).render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <TooltipProvider>
          <MeContext value={ME}>
            <MembersTab org={ORG} me={ME} role={role} />
          </MeContext>
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  await until(() => expect(document.body.querySelector("[data-row]")).not.toBeNull());
  return sent;
};

const row = (key: string) => document.body.querySelector<HTMLElement>(`[data-row="${key}"]`);
const button = (name: string) =>
  [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
    (each) => each.textContent?.trim() === name || each.getAttribute("aria-label") === name,
  );
const dialog = () => document.body.querySelector<HTMLElement>("[role=dialog], [role=alertdialog]");
const entry = (name: string) =>
  [...document.body.querySelectorAll<HTMLElement>("[role=menuitem]")].find(
    (each) => each.textContent === name,
  );

describe("MembersTab", () => {
  afterEach(async () => {
    await unmountRoots();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("adds an existing account and invites from its header", async () => {
    await mount();
    await until(() => expect(button("Add member")?.getAttribute("aria-disabled")).toBeNull());
    await press(button("Add member"));
    await until(() =>
      expect(dialog()?.textContent).toContain("Assign a role to an existing account"),
    );
    await press(button("Cancel"));
    await until(() => expect(dialog()).toBeNull());
    await until(() => expect(button("Invite")?.getAttribute("aria-disabled")).toBeNull());
    await press(button("Invite"));
    await until(() => expect(dialog()?.textContent).toContain("Create invite link"));
  });

  it("changes, moves and removes a membership from the opened person", async () => {
    const sent = await mount();
    await press(row("section:part"));
    await press(row("person:per_bea"));
    const menu = () => button("Manage bea's access here");
    await until(() => expect(menu()).toBeDefined());

    await press(menu());
    await until(() => expect(entry("Edit access…")?.getAttribute("aria-disabled")).toBeNull());
    await press(entry("Edit access…"));
    await until(() => expect(dialog()?.textContent).toContain("Edit access for bea"));
    // The scope it is held on is what moves it.
    expect(dialog()?.textContent).toContain("Scope");
    expect(dialog()?.textContent).toContain("Role");
    await press(button("Cancel"));
    await until(() => expect(dialog()).toBeNull());

    await press(menu());
    await until(() => expect(entry("Remove access…")).toBeDefined());
    await press(entry("Remove access…"));
    await until(() => expect(dialog()?.textContent).toContain("Remove bea?"));
    await press(button("Remove"));
    await until(() => expect(sent).toContain("DELETE /v1/memberships/mem_bea"));
  });

  it("shows only the role the Roles page linked to, until it is cleared", async () => {
    await mount(BuiltInRoles.VIEWER_ROLE_ID);
    const listed = () =>
      [...document.body.querySelectorAll<HTMLElement>('[data-row^="person:"]')].map(
        (each) => each.dataset["row"],
      );
    await until(() => expect(listed()).toEqual(["person:per_bea"]));
    expect(button("Show every role, not only Viewer")).toBeDefined();
    expect(document.body.querySelector("[role=status]")?.textContent).toBe("1 of 3 people");
    await act(async () => button("Show every role, not only Viewer")?.focus());
    await press(button("Show every role, not only Viewer"));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Find a person or role");
  });

  /** "Add member" opened from the project's access. */
  const openOnProject = async (setup: Parameters<typeof node>[0] = {}) => {
    const sent = node(setup);
    const host = document.body.appendChild(document.createElement("div"));
    await act(async () =>
      rooted(host).render(
        <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
          <TooltipProvider>
            <MeContext value={ME}>
              <AccessTab target={{ kind: "project", org: ORG, project: GAMES }} />
            </MeContext>
          </TooltipProvider>
        </QueryClientProvider>,
      ),
    );
    await until(() => expect(button("Add member")?.getAttribute("aria-disabled")).toBeNull());
    await press(button("Add member"));
    await until(() =>
      expect(dialog()?.textContent).toContain("Assign a role to an existing account"),
    );
    return sent;
  };
  /** The dialog's button, not the one behind it that opened it. */
  const submit = () => dialog()?.querySelector<HTMLButtonElement>("button[type=submit]");
  const off = () =>
    submit()?.disabled === true || submit()?.getAttribute("aria-disabled") === "true";
  /** What the select of `label` offers, opened. */
  const choicesOf = async (label: string) => {
    const field = [...(dialog()?.querySelectorAll("label") ?? [])].find(
      (each) => each.textContent === label,
    );
    await press(document.getElementById(field?.htmlFor ?? ""));
    return vi.waitFor(() => {
      const found = [
        ...document.body.querySelectorAll<HTMLElement>(
          '[data-slot="select-content"][data-open] [role=option]',
        ),
      ];
      if (found.length === 0) throw new Error(`no ${label} choice yet`);
      return found;
    });
  };
  // What an option says, without the face drawn beside a person's name.
  const shownText = (option: HTMLElement) => {
    const face = option.querySelector("[aria-hidden=true]")?.textContent ?? "";
    return option.textContent?.slice(face.length);
  };
  const choose = async (label: string, name: string) => {
    const choices = await choicesOf(label);
    // A keyboard's click, as a select takes one without the pointer going down on it first.
    await act(async () => choices.find((each) => shownText(each) === name)?.click());
  };

  it("offers only the roles the node lets them give, as a Safe Host on a project sees", async () => {
    const above = new Set<string>([BuiltInRoles.OWNER_ROLE_ID, BuiltInRoles.HOST_ROLE_ID]);
    await openOnProject({
      refuses: (check) => check.action === "member.grant" && above.has(check.targets.role ?? ""),
    });
    await choicesOf("Role");
    // Open, the list follows the node's answers as they come.
    const offered = () =>
      [
        ...document.body.querySelectorAll<HTMLElement>(
          '[data-slot="select-content"][data-open] [role=option]',
        ),
      ].map(shownText);
    await until(() => expect(offered()).not.toContain("Owner"));
    expect(offered()).not.toContain("Host");
    expect(offered()).toContain("Operator");
  });

  it("says who already holds a role on the place, rather than asking for a refusal", async () => {
    const sent = await openOnProject();
    expect(dialog()?.textContent).not.toContain("replaces");
    await choose("Person", "bea");
    await until(() =>
      expect(dialog()?.textContent).toContain(
        "bea is already Viewer here. Change it from their row in the list.",
      ),
    );
    expect(off()).toBe(true);
    // Elsewhere they hold nothing yet: only exactly the same place is taken.
    await choose("Scope", "Entire organisation");
    await until(() => expect(off()).toBe(false));
    expect(dialog()?.textContent).not.toContain("already");
    await choose("Scope", "games");
    await choose("Person", "dot");
    await until(() => expect(off()).toBe(false));
    await press(submit());
    await until(() => expect(sent).toEqual(["POST /v1/memberships"]));
  });

  it("shows what the picked role gives on the place it is given on, once unfolded", async () => {
    await openOnProject();
    const tree = () => dialog()?.querySelector('[aria-label="Permissions this role gives"]');
    const groups = () =>
      [...(tree()?.querySelectorAll('[aria-level="1"]') ?? [])].map((each) =>
        each.getAttribute("aria-label"),
      );
    await until(() => expect(button("Permissions")).toBeDefined());
    expect(tree()).toBeNull();
    await press(button("Permissions"));
    await until(() => expect(groups()).toContain("Power, 0 of 2"));
    await choose("Role", "Owner");
    await until(() => expect(groups()).toContain("Power, 2 of 2"));
    // Creating projects is the organisation's: it shows, and counts, only there.
    expect(groups()).toContain("Servers and projects, 4 of 4");
    await choose("Scope", "Entire organisation");
    await until(() => expect(groups()).toContain("Servers and projects, 5 of 5"));
  });

  it("offers the built-in roles and those in use to whoever may not list the organisation's", async () => {
    await openOnProject({
      listsRoles: false,
      list: {
        ...LIST,
        roles: [...ROLES, { id: "rol_keeper", name: "Keeper", permissions: [], builtIn: false }],
      },
    });
    const names = (await choicesOf("Role")).map((each) => each.textContent);
    expect(names).toEqual(["Owner", "Host", "Maintainer", "Operator", "Viewer", "Keeper"]);
    await act(async () => document.body.querySelector<HTMLElement>("[role=option]")?.click());
    await choose("Person", "dot");
    await until(() => expect(off()).toBe(false));
  });

  it("adds an existing account from a project's access, on that project", async () => {
    await openOnProject();
    // The scope is the last field: the project it was opened from.
    const scope = () =>
      [...(dialog()?.querySelectorAll('[data-slot="select-trigger"]') ?? [])].at(-1);
    await until(() => expect(scope()?.textContent).toContain("games"));
  });
});
