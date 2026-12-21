import { BuiltInRoles, Permissions } from "@alloco/contract/pure";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { keys } from "../api/keys.ts";
import { membershipsQuery } from "../api/orgAdmin.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { delivered, json, press, rooted, typed, unmountRoots, until } from "../test/dom.ts";
import { ADA, listedPlace } from "../test/fixtures.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { type Place, scopeOf } from "./nearest.ts";
import { FLOOR_NOTE } from "./PermissionOutline.tsx";
import { WhoHasAccess } from "./WhoHasAccess.tsx";

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5a";
const GAMES = "prj_01kbx6z1yq8wqz3y3m2v9n4t51";
const PAPER = "unt_01kbx6z1yq8wqz3y3m2v9n4t51";
const target: Place = { kind: "project", org: ORG, project: GAMES };
const SCOPE = scopeOf(target);

type Decision = Schemas["CapabilityDecision"];

const ALLOW: Decision = { status: "allow", reason: null, missing: [], extendUrl: null };
const DENY: Decision = { status: "deny", reason: "Not allowed.", missing: [], extendUrl: null };

const ROLES: Array<Schemas["MembershipRole"]> = BuiltInRoles.TENANT_ROLES.map((role) => ({
  id: role.id,
  name: role.name,
  permissions: [...Permissions.sorted(Permissions.closed(role.permissions))],
  builtIn: true,
}));

const grant = (username: string, scope: string, roleId: string): Schemas["Membership"] => ({
  id: `mem_${username}_${scope.replace(":", "_")}`,
  person: { id: `per_${username}`, username, disabled: false },
  scope,
  roleId,
  createdAt: "2026-03-01T10:00:00Z",
});

const number = (index: number) => String(index).padStart(2, "0");

/** Forty-five people added on the project, two on the organisation, one on a server only. */
const CROWD: Schemas["MembershipList"] = {
  cursor: "c1",
  roles: ROLES,
  places: [
    listedPlace(`org:${ORG}`, ["Acme"]),
    listedPlace(SCOPE, ["Acme", "games"], { org: ORG }),
    listedPlace(`unit:${PAPER}`, ["Acme", "games", "paper"], { org: ORG, project: GAMES }),
  ],
  memberships: [
    ...Array.from({ length: 45 }, (_, index) =>
      grant(`p${number(index)}`, SCOPE, BuiltInRoles.OPERATOR_ROLE_ID),
    ),
    grant("ada", `org:${ORG}`, BuiltInRoles.OWNER_ROLE_ID),
    grant("ada", SCOPE, BuiltInRoles.VIEWER_ROLE_ID),
    grant("bea", `org:${ORG}`, BuiltInRoles.OWNER_ROLE_ID),
    grant("cid", `unit:${PAPER}`, BuiltInRoles.HOST_ROLE_ID),
  ],
};

/** How many capability checks the node has answered, and every path the panel asked for. */
const answered = { checks: 0, paths: new Set<string>() };

const node = (list: Schemas["MembershipList"], decide: () => Decision) => {
  let served = list;
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    answered.paths.add(path);
    if (path === "/v1/checks") {
      answered.checks += 1;
      const body: { readonly checks: ReadonlyArray<unknown> } = await request.json();
      return json({ cursor: "c1", decisions: body.checks.map(decide) });
    }
    if (path === "/v1/memberships") return json(served);
    if (path.startsWith("/v1/memberships/") && request.method === "DELETE") {
      const gone = path.slice("/v1/memberships/".length);
      served = { ...served, memberships: served.memberships.filter((each) => each.id !== gone) };
      return new Response(null, { status: 204 });
    }
    return json({ title: "Service unavailable", status: 503 }, 503);
  });
};

function Harness({ at, recipesOnly }: { readonly at: Place; readonly recipesOnly: boolean }) {
  const memberships = useQuery(membershipsQuery(scopeOf(at)));
  return (
    <WhoHasAccess
      title="Who has access"
      target={at}
      query={memberships}
      me="per_ada"
      recipesOnly={recipesOnly}
    />
  );
}

interface Mounted {
  readonly decide?: () => Decision;
  readonly recipesOnly?: boolean;
  readonly at?: Place;
  /** What the viewer holds on the node. */
  readonly node?: Schemas["Me"]["node"];
}

const mount = async (
  list = CROWD,
  { decide = () => ALLOW, recipesOnly = false, at = target, node: onNode = [] }: Mounted = {},
) => {
  node(list, decide);
  const client = createQueryClient({ retryDelay: 0 });
  const host = document.body.appendChild(document.createElement("div"));
  await act(async () =>
    rooted(host).render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <MeContext value={{ ...ADA, node: onNode }}>
            <Harness at={at} recipesOnly={recipesOnly} />
          </MeContext>
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  await until(() => expect(rows().length).toBeGreaterThan(0));
  return client;
};

/** The rows of the list: its headings, people and batches, not the rows of an opened outline. */
const rows = () =>
  [...document.body.querySelectorAll<HTMLElement>("[data-row]")].filter(
    (each) => each.closest('[role="tree"]') === null,
  );
const rowOf = (key: string) => rows().find((each) => each.dataset["row"] === key);
const people = () =>
  rows()
    .filter((each) => each.dataset["row"]?.startsWith("person:"))
    .map((each) => each.dataset["row"]?.slice("person:per_".length));
const focused = () => document.activeElement?.getAttribute("data-row");
const button = (name: string) =>
  [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
    (each) => each.textContent?.trim() === name || each.getAttribute("aria-label") === name,
  );
const entry = (name: string) =>
  [...document.body.querySelectorAll<HTMLElement>("[role=menuitem]")].find(
    (each) => each.textContent === name,
  );

/** The rows of what `name` holds on `place`: each group by its label, each permission by its own. */
const holds = (name: string, place: string) =>
  [
    ...document.body.querySelectorAll<HTMLElement>(
      `[aria-label="What ${name} holds on ${place}"] [role=treeitem]`,
    ),
  ].map((each) => each.getAttribute("aria-label") ?? each.textContent ?? "");
/** Asks the list who can do `label`. */
const ask = async (label: string) => {
  await act(async () =>
    document.body.querySelector<HTMLElement>('[aria-label="Who can"]')?.click(),
  );
  const option = await vi.waitFor(() => {
    const found = [...document.body.querySelectorAll<HTMLElement>("[role=option]")].find(
      (each) => each.textContent === label,
    );
    if (found === undefined) throw new Error("no option yet");
    return found;
  });
  await act(async () => option.click());
};

describe("WhoHasAccess", () => {
  afterEach(async () => {
    await unmountRoots();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("opens only the nearest section, tallies the shut ones, and folds from a heading", async () => {
    await mount();
    const here = rowOf(`section:${SCOPE}`);
    const above = rowOf(`section:org:${ORG}`);
    const part = rowOf("section:part");
    expect([here, above, part].map((each) => each?.getAttribute("aria-expanded"))).toEqual([
      "true",
      "false",
      "false",
    ]);
    expect(here?.textContent).toContain("46");
    expect(above?.textContent).toContain("From Acme");
    expect(above?.textContent).toContain("1 Owner");
    expect(part?.textContent).toContain("paper 1");
    const header = document.body.querySelector("h2");
    expect(header?.textContent).toContain("48");

    await press(here);
    expect(rowOf(`section:${SCOPE}`)?.getAttribute("aria-expanded")).toBe("false");
    expect(people()).toEqual([]);
    await press(rowOf("section:part"));
    expect(people()).toEqual(["cid"]);
  });

  it("keeps an empty Added here as a heading with a note, and opens the nearest section", async () => {
    await mount({
      ...CROWD,
      memberships: CROWD.memberships.filter((each) => each.scope === `org:${ORG}`),
    });
    const here = rowOf(`section:${SCOPE}`);
    expect(here?.hasAttribute("aria-expanded")).toBe(false);
    expect(here?.textContent).toContain("0");
    expect(document.body.textContent).toContain(
      "Nobody was added here. Everyone below has access from above.",
    );
    expect(rowOf(`section:org:${ORG}`)?.getAttribute("aria-expanded")).toBe("true");
    expect(people()).toEqual(["ada", "bea"]);
    await press(here);
    expect(rowOf(`section:org:${ORG}`)?.getAttribute("aria-expanded")).toBe("true");
  });

  it("lists twenty at a time", async () => {
    await mount();
    expect(people()).toHaveLength(20);
    expect(rowOf(`more:${SCOPE}`)?.textContent).toContain("Show 20 more");
    await press(rowOf(`more:${SCOPE}`));
    expect(people()).toHaveLength(40);
    expect(rowOf(`more:${SCOPE}`)?.textContent).toContain("Show 6 more");
    await press(rowOf(`more:${SCOPE}`));
    expect(people()).toHaveLength(46);
    expect(rowOf(`more:${SCOPE}`)).toBeUndefined();
  });

  it("filters rows, counts and the header alike, a batch at a time", async () => {
    await mount();
    const input = document.body.querySelector<HTMLInputElement>(
      'input[aria-label="Find a person or role"]',
    );
    if (input === null) throw new Error("no filter");
    await typed(input, "p1");
    expect(people()).toEqual(Array.from({ length: 10 }, (_, index) => `p1${index}`));
    expect(document.body.querySelector("h2")?.textContent).toContain("10 of 48");
    expect(rowOf(`section:org:${ORG}`)).toBeUndefined();
    await typed(input, "owner");
    expect(people()).toEqual(["ada", "bea"]);
    expect(rowOf(`section:${SCOPE}`)?.textContent).toContain("1 of 46");
    await typed(input, "nobody");
    expect(document.body.textContent).toContain("Nobody matches");
  });

  it("starts every filter with what it finds open, and keeps apart what was folded at rest", async () => {
    await mount();
    const org = `section:org:${ORG}`;
    await press(rowOf(org));
    expect(people()).toContain("bea");
    const input = document.body.querySelector<HTMLInputElement>(
      'input[aria-label="Find a person or role"]',
    );
    if (input === null) throw new Error("no filter");
    await typed(input, "bea");
    expect(people()).toEqual(["bea"]);
    // Folded by hand, it stays so until the filter changes.
    await press(rowOf(org));
    expect(people()).toEqual([]);
    await typed(input, "be");
    expect(people()).toEqual(["bea"]);
    await press(rowOf(org));
    await typed(input, "");
    expect(rowOf(org)?.getAttribute("aria-expanded")).toBe("true");
    expect(rowOf("section:part")?.getAttribute("aria-expanded")).toBe("false");
    // The same words again are a new search.
    await typed(input, "be");
    expect(people()).toEqual(["bea"]);
    await typed(input, "");
    await ask("Run commands in the container");
    await until(() => expect(rowOf(org)?.getAttribute("aria-expanded")).toBe("true"));
  });

  it("names where an opened person holds more than on the place itself", async () => {
    await mount({
      ...CROWD,
      memberships: [
        grant("mia", SCOPE, BuiltInRoles.VIEWER_ROLE_ID),
        grant("mia", `unit:${PAPER}`, BuiltInRoles.OPERATOR_ROLE_ID),
        grant("ola", SCOPE, BuiltInRoles.OPERATOR_ROLE_ID),
        grant("ola", `unit:${PAPER}`, BuiltInRoles.VIEWER_ROLE_ID),
      ],
    });
    await press(rowOf("person:per_mia"));
    const more = "They hold more on paper, through their role there.";
    expect(document.body.textContent).toContain(more);
    await press(rowOf("person:per_mia"));
    // A lesser role there adds nothing to say.
    await press(rowOf("person:per_ola"));
    await until(() => expect(document.body.textContent).not.toContain(more));
    expect(document.body.textContent).not.toContain("They hold more");
  });

  it("names every place from the list alone, reading no organisation, project or server", async () => {
    answered.paths.clear();
    await mount();
    await press(rowOf("section:part"));
    await press(rowOf("person:per_cid"));
    const added = document.body.querySelector('[aria-label="Where cid was added"]');
    expect(added?.textContent).toContain("paper");
    expect(rowOf(`section:org:${ORG}`)?.textContent).toContain("From Acme");
    await delivered();
    // The organisation's roles are the Edit dialog's to offer, not where anything sits.
    expect([...answered.paths].filter((path) => !path.endsWith("/roles")).toSorted()).toEqual([
      "/v1/checks",
      "/v1/memberships",
    ]);
  });

  it("opens a person onto where they were added and what it all comes to here", async () => {
    await mount();
    await press(rowOf("person:per_ada"));
    expect(rowOf("person:per_ada")?.getAttribute("aria-expanded")).toBe("true");
    const added = document.body.querySelector('[aria-label="Where ada was added"]');
    expect(added?.textContent).toContain("games");
    expect(added?.textContent).toContain("Viewer");
    expect(added?.textContent).toContain("Acme");
    expect(added?.textContent).toContain("Owner");
    const holds = document.body.querySelector<HTMLElement>(
      '[aria-label="What ada holds on this project"]',
    );
    expect(holds).not.toBeNull();
    // Owner on Acme brings what Viewer here does not, and each says where it comes from.
    const send = [...(holds?.querySelectorAll("[role=treeitem]") ?? [])].find((each) =>
      each.textContent?.includes("Send console commands"),
    );
    expect(send?.textContent).toContain("Owner on Acme");
    expect(send?.textContent).not.toContain("Viewer here");
    await until(() =>
      expect(added?.querySelector('[aria-label="Manage ada\'s access here"]')).not.toBeNull(),
    );
  });

  it("lists only what an opened person holds until asked for all, and what any access brings once", async () => {
    await mount({ ...CROWD, memberships: [grant("vic", SCOPE, BuiltInRoles.VIEWER_ROLE_ID)] });
    await press(rowOf("person:per_vic"));
    const held = holds("vic", "this project");
    expect(held).toContainEqual(expect.stringContaining("View console and logs"));
    expect(held.join()).not.toContain("Send console commands");
    expect(held.join()).not.toContain("View status, usage and addresses");
    expect(document.body.textContent?.split(FLOOR_NOTE)).toHaveLength(2);
    const given = held.filter((each) => !/, \d+ of \d+$/u.test(each)).length;
    expect(document.body.textContent).toMatch(
      new RegExp(`\\D${given} of \\d+ on this project`, "u"),
    );

    await press(button("Show all"));
    const all = holds("vic", "this project");
    expect(all.join()).toContain("Send console commands");
    expect(all.join()).not.toContain("View status, usage and addresses");
    await press(button("Show held only"));
    expect(holds("vic", "this project")).toEqual(held);
  });

  it("shows in an opened person what they were found by, though held on a part or folded before", async () => {
    await mount({
      ...CROWD,
      memberships: [
        grant("mia", SCOPE, BuiltInRoles.VIEWER_ROLE_ID),
        grant("mia", `unit:${PAPER}`, BuiltInRoles.OPERATOR_ROLE_ID),
        grant("ola", SCOPE, BuiltInRoles.OPERATOR_ROLE_ID),
      ],
    });
    await press(rowOf("person:per_mia"));
    await press(rowOf("person:per_ola"));
    const power = document.body.querySelector(
      '[aria-label="What ola holds on this project"] [data-row="group:power"]',
    );
    await press(power);
    expect(holds("ola", "this project").join()).not.toContain(
      "Start, stop, restart and resolve alerts",
    );
    expect(holds("mia", "paper")).toEqual([]);

    await ask("Start, stop, restart and resolve alerts");
    await until(() => expect(people()).toEqual(["mia", "ola"]));
    expect(holds("ola", "this project").join()).toContain(
      "Start, stop, restart and resolve alerts",
    );
    expect(holds("mia", "paper").join()).toContain("Start, stop, restart and resolve alerts");
  });

  it("says who is not listed, and leads to them only whoever may open the node's people", async () => {
    const note = "Access given through the node is not listed here.";
    const link = () =>
      [...document.body.querySelectorAll("a")].find(
        (each) => each.textContent === "See node access",
      );
    await mount(CROWD, { node: ["node.read"] });
    expect(document.body.textContent).toContain(note);
    expect(link()).toBeUndefined();
    await unmountRoots();
    document.body.innerHTML = "";
    await mount(CROWD, { node: ["members.read"] });
    expect(document.body.textContent).toContain(note);
    expect(link()?.getAttribute("href")).toBe("/node/people");
  });

  it("marks a disabled person, and says once that they can do nothing", async () => {
    await mount({
      ...CROWD,
      memberships: CROWD.memberships.map((each) =>
        each.person.username === "ada"
          ? { ...each, person: { ...each.person, disabled: true } }
          : each,
      ),
    });
    expect(rowOf("person:per_ada")?.textContent).toContain("Disabled");
    expect(rowOf("person:per_p00")?.textContent).not.toContain("Disabled");
    await press(rowOf("person:per_ada"));
    expect(document.body.textContent).toContain(
      "ada's account is disabled: they can do nothing until it is enabled again.",
    );
    expect(document.body.querySelector('[aria-label^="What ada holds"]')).toBeNull();
    expect(document.body.querySelector('[aria-label="Where ada was added"]')).not.toBeNull();
  });

  it("says where only recipes run that nobody can run commands, and still lists who holds it", async () => {
    await mount(CROWD, { recipesOnly: true });
    // Unfiltered, it names no filter for administrators.
    expect(document.body.querySelector('[aria-label="Who can"]')?.textContent).toContain(
      "Any permission",
    );
    await ask("Run commands in the container");
    const refused = "This organisation runs recipes only, so nobody can do this here yet.";
    await until(() => expect(document.body.textContent).toContain(refused));
    expect(people()).toEqual(["ada", "bea", "cid"]);

    await press(rowOf("person:per_ada"));
    const holds = document.body.querySelector<HTMLElement>(
      '[aria-label="What ada holds on this project"]',
    );
    const exec = [...(holds?.querySelectorAll("[role=treeitem]") ?? [])].find((each) =>
      each.textContent?.includes("Run commands in the container"),
    );
    expect(exec?.textContent).toContain("Recipes only");
    // Once under the picker, and once in the opened person.
    expect(document.body.textContent?.split("runs recipes only")).toHaveLength(3);
  });

  it("shows no way to change anything to whoever may not, on a server, a project or an organisation", async () => {
    const places: ReadonlyArray<readonly [Place, string]> = [
      [{ kind: "unit", org: ORG, project: GAMES, unit: PAPER }, "cid"],
      [target, "ada"],
      [{ kind: "org", org: ORG }, "ada"],
    ];
    for (const [at, name] of places) {
      await mount(CROWD, { decide: () => DENY, at });
      const before = answered.checks;
      await press(rowOf(`person:per_${name}`));
      await until(() => expect(answered.checks).toBeGreaterThan(before));
      await delivered();
      expect(document.body.querySelector(`[aria-label="Where ${name} was added"]`)).not.toBeNull();
      expect(document.body.querySelector('[aria-label^="Manage "]')).toBeNull();
      await unmountRoots();
      document.body.innerHTML = "";
    }
  });

  it("is headings over lists of disclosures in tab order, with no tree but an opened outline", async () => {
    await mount();
    await press(rowOf("person:per_ada"));
    const heading = rowOf(`section:${SCOPE}`);
    expect(heading?.tagName).toBe("BUTTON");
    expect(heading?.parentElement?.tagName).toBe("H3");
    expect(heading?.getAttribute("aria-expanded")).toBe("true");
    const panel = document.getElementById(heading?.getAttribute("aria-controls") ?? "");
    const ada = rowOf("person:per_ada");
    expect(ada?.tagName).toBe("BUTTON");
    expect(ada?.parentElement?.tagName).toBe("LI");
    expect(ada?.parentElement?.parentElement?.tagName).toBe("UL");
    expect(panel?.contains(ada ?? null)).toBe(true);
    const view = document.getElementById(ada?.getAttribute("aria-controls") ?? "");
    expect(view?.querySelector('[aria-label="Where ada was added"]')).not.toBeNull();
    // The one tree is the opened person's outline, and every treeitem is in it.
    expect(
      [...document.body.querySelectorAll('[role="tree"]')].map((each) =>
        each.getAttribute("aria-label"),
      ),
    ).toEqual(["What ada holds on this project"]);
    expect(
      [...document.body.querySelectorAll('[role="treeitem"]')].every(
        (each) => each.closest('[role="tree"]') !== null,
      ),
    ).toBe(true);
    expect(rows().every((each) => each.tabIndex === 0)).toBe(true);
  });

  it("hands focus to the person now in the place of one whose last grant was removed", async () => {
    await mount();
    await press(rowOf("person:per_p03"));
    const menu = () => button("Manage p03's access here");
    await until(() => expect(menu()).toBeDefined());
    await act(async () => menu()?.focus());
    await press(menu());
    await until(() => expect(entry("Remove access…")).toBeDefined());
    await press(entry("Remove access…"));
    await until(() => expect(button("Remove")).toBeDefined());
    await press(button("Remove"));
    await until(() => expect(rowOf("person:per_p03")).toBeUndefined());
    await until(() => expect(focused()).toBe("person:per_p04"));
  });

  it("hands focus to the person now in the place of the focused one when they go", async () => {
    const client = await mount();
    await act(async () => rowOf("person:per_p03")?.focus());
    await act(async () =>
      client.setQueryData(keys.memberships(SCOPE), {
        ...CROWD,
        memberships: CROWD.memberships.filter((each) => each.person.username !== "p03"),
      }),
    );
    await until(() => expect(rowOf("person:per_p03")).toBeUndefined());
    expect(focused()).toBe("person:per_p04");
  });

  it("moves focus to the first of the next twenty", async () => {
    await mount();
    await act(async () => rowOf(`more:${SCOPE}`)?.focus());
    await press(rowOf(`more:${SCOPE}`));
    expect(people()).toHaveLength(40);
    expect(focused()).toBe("person:per_p19");
  });

  it("leaves focus in the filter box while typing takes the focused row away", async () => {
    await mount();
    await act(async () => rowOf("person:per_p05")?.focus());
    const input = document.body.querySelector<HTMLInputElement>(
      'input[aria-label="Find a person or role"]',
    );
    if (input === null) throw new Error("no filter");
    await act(async () => input.focus());
    await typed(input, "p1");
    expect(rowOf("person:per_p05")).toBeUndefined();
    expect(document.activeElement).toBe(input);
  });
});
