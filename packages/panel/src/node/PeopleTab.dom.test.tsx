import { BuiltInRoles, Permissions } from "@alloco/contract/pure";
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { delivered, json, press, rooted, typed, unmountRoots, until } from "../test/dom.ts";
import { ADA, listedPlace } from "../test/fixtures.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { PeopleTab } from "./PeopleTab.tsx";

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5a";
const GAMES = "prj_01kbx6z1yq8wqz3y3m2v9n4t51";

const ROLES = [...BuiltInRoles.TENANT_ROLES, ...BuiltInRoles.NODE_ROLES].map((role) => ({
  id: role.id,
  name: role.name,
  permissions: [...Permissions.sorted(Permissions.closed(role.permissions))],
  builtIn: true,
}));

const KEEPER = { id: "rol_keeper", name: "Access keeper", permissions: [], builtIn: false };

const person = (username: string, roleId: string | null): Schemas["Person"] => ({
  id: `per_${username}`,
  username,
  nodeMembership: roleId === null ? null : { id: `mem_${username}_node`, roleId },
  disabled: false,
  createdAt: "2026-03-01T10:00:00Z",
  activeSessionCount: 0,
});

const grant = (username: string, scope: string, roleId: string): Schemas["Membership"] => ({
  id: `mem_${username}_${scope.replace(":", "_")}`,
  person: { id: `per_${username}`, username, disabled: false },
  scope,
  roleId,
  createdAt: "2026-03-01T10:00:00Z",
});

/** What the panel asks the node, in part. */
interface Asked {
  readonly action: string;
  readonly targets: { readonly scope?: string };
}

/** Whoever mounts it may list the node's members, or not, and holds `node` on it; nothing else. */
const mount = async ({
  listsMembers = true,
  node = [],
  others = [],
}: {
  readonly listsMembers?: boolean;
  readonly node?: Schemas["Me"]["node"];
  readonly others?: ReadonlyArray<Schemas["Person"]>;
} = {}) => {
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/checks") {
      const body: { readonly checks: ReadonlyArray<Asked> } = await request.json();
      return json({
        cursor: "c1",
        decisions: body.checks.map((check) =>
          listsMembers && check.action === "member.list" && check.targets.scope === "node"
            ? { status: "allow", reason: null, missing: [], extendUrl: null }
            : { status: "deny", reason: "Not allowed.", missing: [], extendUrl: null },
        ),
      });
    }
    if (path === "/v1/people") {
      return json({
        cursor: "c1",
        people: [
          person("ada", BuiltInRoles.NODE_VIEWER_ROLE_ID),
          person("bea", null),
          ...others,
          ...["cid", "dot", "eli", "fay"].map((name) => person(name, null)),
        ],
      });
    }
    if (path === "/v1/node/roles") return json({ cursor: "c1", roles: [...ROLES, KEEPER] });
    if (path === "/v1/memberships") {
      return json({
        cursor: "c1",
        roles: ROLES,
        places: [
          listedPlace("node", []),
          listedPlace(`org:${ORG}`, ["Acme"]),
          listedPlace(`project:${GAMES}`, ["Acme", "games"], { org: ORG }),
        ],
        memberships: [
          grant("ada", "node", BuiltInRoles.NODE_VIEWER_ROLE_ID),
          grant("ada", `org:${ORG}`, BuiltInRoles.OWNER_ROLE_ID),
          grant("bea", `project:${GAMES}`, BuiltInRoles.HOST_ROLE_ID),
        ],
      });
    }
    return json({ title: "Service unavailable", status: 503 }, 503);
  });
  const host = document.body.appendChild(document.createElement("div"));
  await act(async () =>
    rooted(host).render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <TooltipProvider>
          <MeContext value={{ ...ADA, node }}>
            <PeopleTab me={ADA.person.id} />
          </MeContext>
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  await until(() => expect(section("others")).not.toBeNull());
};

/** The heading of a section of the list, there while it has anyone to show. */
const section = (id: string) =>
  document.body.querySelector<HTMLElement>(`[data-row="section:${id}"]`);
const names = () =>
  [...document.body.querySelectorAll("tbody td:first-child .font-medium")].map(
    (each) => each.textContent,
  );
const find = async (text: string) => {
  const filter = document.body.querySelector<HTMLInputElement>(
    'input[aria-label="Filter by name, role or status"]',
  );
  if (filter === null) throw new Error("no filter");
  await typed(filter, text);
};

const toggle = (username: string) =>
  document.body.querySelector<HTMLButtonElement>(
    `button[aria-label="Where ${username} was added"]`,
  );
const added = (username: string) =>
  document.body.querySelector<HTMLElement>(
    `[aria-label="Where ${username} was added"]:not(button)`,
  );

describe("PeopleTab", () => {
  afterEach(async () => {
    await unmountRoots();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("opens a person onto where they were added across the node and what they hold on it", async () => {
    await mount();
    await until(() => expect(toggle("ada")).not.toBeNull());
    await press(toggle("ada"));
    expect(toggle("ada")?.getAttribute("aria-expanded")).toBe("true");
    await until(() => expect(added("ada")?.textContent).toContain("Acme"));
    expect(added("ada")?.textContent).toContain("This node");
    expect(added("ada")?.textContent).toContain("Node Viewer");
    expect(added("ada")?.textContent).toContain("Owner");
    const holds = document.body.querySelector('[aria-label="What ada holds on this node"]');
    expect(holds?.textContent).toContain("View node health, logs and activity");
  });

  it("says when someone holds nothing on the node itself", async () => {
    await mount();
    await press(section("others"));
    await until(() => expect(toggle("bea")).not.toBeNull());
    await press(toggle("bea"));
    await until(() => expect(added("bea")?.textContent).toContain("games"));
    expect(document.body.textContent).toContain(
      "Nothing on the node itself: all they hold is in the places listed above.",
    );
    expect(document.body.querySelector('[aria-label^="What bea holds"]')).toBeNull();
  });

  it("offers no way in to whoever may read people but not the node's members", async () => {
    await mount({ listsMembers: false });
    await delivered();
    expect(toggle("ada")).toBeNull();
    expect(document.body.querySelector('[aria-label^="Where "]')).toBeNull();
    expect(document.body.textContent).toContain("ada");
  });

  it("finds by node role only those who hold one", async () => {
    await mount({ node: ["people.read", "members.read"] });
    await find("node");
    const rows = [...document.body.querySelectorAll("tbody tr")].map((row) => row.textContent);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("Node Viewer");
  });

  it("lists who holds a role on the node first, and every other account folded under its own heading", async () => {
    await mount();
    expect(section("node")?.textContent).toBe("Node access1");
    expect(section("others")?.textContent).toBe("Other accounts5");
    expect(names()).toEqual(["ada"]);
    await press(section("others"));
    expect(names()).toEqual(["ada", "bea", "cid", "dot", "eli", "fay"]);
    await press(section("node"));
    await until(() => expect(names()).toEqual(["bea", "cid", "dot", "eli", "fay"]));
    expect(document.body.querySelector("h2")?.textContent).toBe("People6");
  });

  it("searches both sections, folded or not, and leaves out one with nobody kept", async () => {
    await mount();
    await find("bea");
    expect(names()).toEqual(["bea"]);
    expect(section("node")).toBeNull();
    expect(section("others")?.textContent).toBe("Other accounts1 of 5");
    await find("d");
    expect(names()).toEqual(["ada", "cid", "dot"]);
    await find("nobody");
    expect(document.body.textContent).toContain("No matching people.");
    await find("");
    expect(names()).toEqual(["ada"]);
  });

  it("reads an organisation's role held on the node without a group of the node's", async () => {
    await mount({
      node: ["people.read", "members.read"],
      others: [person("olga", BuiltInRoles.OPERATOR_ROLE_ID)],
    });
    const open = async (name: string) => {
      const badge = [...document.body.querySelectorAll("button")].find((each) =>
        each.textContent?.startsWith(`View ${name}`),
      );
      await press(badge);
      return vi.waitFor(() => {
        const tree = document.body.querySelector('[aria-label="Permissions this role gives"]');
        if (tree === null) throw new Error("not open yet");
        return [...tree.querySelectorAll("[aria-level='1']")].map((row) =>
          row.getAttribute("aria-label"),
        );
      });
    };
    const groups = await open("Operator");
    expect(groups).toContain("Console, 2 of 3");
    expect(groups.join()).not.toContain("Node,");
  });

  it("opens a section again for each search, though it was opened by hand before", async () => {
    await mount();
    await press(section("others"));
    await find("bea");
    expect(names()).toEqual(["bea"]);
    await press(section("others"));
    await until(() => expect(names()).toEqual([]));
    await find("be");
    expect(names()).toEqual(["bea"]);
    await find("");
    expect(names()).toEqual(["ada", "bea", "cid", "dot", "eli", "fay"]);
  });

  it("shows a menu only where the viewer may do something", async () => {
    await mount({ node: ["people.read"] });
    await delivered();
    expect(document.body.querySelector('[aria-label="Actions for ada"]')).toBeNull();
    await unmountRoots();
    document.body.innerHTML = "";
    await mount({ node: ["people.read", "people.manage"] });
    expect(document.body.querySelector('[aria-label="Actions for ada"]')).not.toBeNull();
  });

  it("says what no node role leaves someone with only while none is chosen", async () => {
    await mount({
      node: ["people.read", "members.read", "node.access"],
      others: [person("nadia", KEEPER.id)],
    });
    await press(document.body.querySelector('[aria-label="Actions for nadia"]'));
    const entry = await vi.waitFor(() => {
      const found = [...document.body.querySelectorAll("[role=menuitem]")].find(
        (each) => each.textContent === "Change node role",
      );
      if (found === undefined) throw new Error("no menu yet");
      return found;
    });
    await press(entry);
    const dialog = () => document.body.querySelector("[role=dialog]");
    const trigger = () => dialog()?.querySelector('[data-slot="select-trigger"]');
    await until(() => expect(trigger()?.textContent).toContain("Access keeper"));
    const none = "Only what their organisations give them.";
    expect(dialog()?.textContent).not.toContain(none);
    await press(trigger());
    const option = await vi.waitFor(() => {
      const found = [...document.body.querySelectorAll<HTMLElement>("[role=option]")].find(
        (each) => each.textContent === "No node role",
      );
      if (found === undefined) throw new Error("no option yet");
      return found;
    });
    await act(async () => option.click());
    await until(() => expect(dialog()?.textContent).toContain(none));
  });

  it("offers an invite to whoever gives access to the node, and adding to who manages accounts", async () => {
    await mount({ node: ["people.read", "members.read", "node.access"] });
    const buttons = () =>
      [...document.body.querySelectorAll("button")].map((button) => button.textContent.trim());
    expect(buttons()).toContain("Invite person");
    expect(buttons()).not.toContain("Add person");
  });
});
