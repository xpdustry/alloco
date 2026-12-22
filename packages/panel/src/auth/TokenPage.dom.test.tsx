import { BuiltInRoles, Permissions, Places } from "@alloco/contract/pure";
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { keys } from "../api/keys.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { navigate } from "../navigation/router.ts";
import { answerChecks, delivered, json, until } from "../test/dom.ts";
import { ADA as ME } from "../test/fixtures.ts";
import { TokenPage } from "./TokenPage.tsx";

const TOKEN = "tok_01kbx6z1yq8wqz3y3m2v9n4t5e";
const ORG_ID = "org_01kbx6z1yq8wqz3y3m2v9n4t5g";
const UNIT = "unt_01kbx6z1yq8wqz3y3m2v9n4t5d";

const DEPLOY: Schemas["AgentToken"] = {
  id: TOKEN,
  name: "Deploy bot",
  ownerId: ME.person.id,
  grants: [
    { scope: `unit:${UNIT}`, permission: "files.read" },
    { scope: `unit:${UNIT}`, permission: "settings.write" },
  ],
  followsOwner: false,
  createdAt: "2026-12-01T00:00:00.000Z",
  lastUsedAt: null,
  expiresAt: null,
  revokedAt: null,
};

interface Check {
  readonly targets: { readonly grants?: ReadonlyArray<{ readonly permission: string }> };
}

/**
 * Opens `url` on a node holding the person's one token. The owner holds nothing of the node
 * itself, so a check that would hand out one of its permissions is denied; the PATCH is answered
 * with `patched`.
 */
const open = async (
  url: string,
  patched: (body: unknown) => Response = () => json(DEPLOY),
  token: typeof DEPLOY = DEPLOY,
) => {
  navigate(url, { replace: true });
  const sent: Array<unknown> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/me/tokens") return json({ cursor: "c1", tokens: [token] });
    if (path === `/v1/me/tokens/${TOKEN}` && request.method === "PATCH") {
      const body: unknown = await request.json();
      sent.push(body);
      return patched(body);
    }
    if (path === "/v1/orgs") return json({ cursor: "c1", organisations: [] });
    if (path === "/v1/checks") {
      const body: { readonly checks: ReadonlyArray<Check> } = await request.json();
      return json({
        cursor: "c1",
        decisions: body.checks.map((check) =>
          check.targets.grants?.some((grant) => grant.permission.startsWith("node.")) === true
            ? { status: "deny", reason: "Above your access.", missing: [], extendUrl: null }
            : { status: "allow", reason: null, missing: [], extendUrl: null },
        ),
      });
    }
    return json({}, 404);
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <MeContext value={ME}>
          <TokenPage token={new URL(url, "http://node").pathname.split("/").at(-1) ?? ""} />
        </MeContext>
      </QueryClientProvider>,
    );
  });
  const button = (name: string | RegExp) =>
    [...host.querySelectorAll("button")].find((each) =>
      typeof name === "string" ? each.textContent?.trim() === name : name.test(each.textContent),
    );
  const box = (label: string) =>
    host.querySelector<HTMLElement>(`[role=checkbox][aria-label="${label}"]`);
  return {
    host,
    sent,
    button,
    box,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
};

const link = (adds: ReadonlyArray<string>, reason?: string) =>
  `/account/tokens/${TOKEN}?${[
    ...adds.map((add) => `add=${add}`),
    ...(reason === undefined ? [] : [`reason=${encodeURIComponent(reason)}`]),
  ].join("&")}`;

describe("TokenPage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("extends a live token only to a later date, sending only the new expiry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2030, 0, 1));
    // 59 days left: a week or a month from now would shorten it.
    const expiring = { ...DEPLOY, expiresAt: "2030-03-01T00:00:00.000Z" };
    const page = await open(`/account/tokens/${TOKEN}`, () => json(expiring), expiring);
    await until(() => expect(page.button("Extend")).toBeDefined());
    await act(async () => page.button("Extend")?.click());
    const inDialog = () => [
      ...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ];
    const confirm = () => inDialog().find((each) => each.textContent?.trim() === "Extend");
    await until(() => expect(confirm()).toBeDefined());
    const choices = [...document.body.querySelectorAll('[role="dialog"] [aria-pressed]')].map(
      (each) => each.textContent?.trim(),
    );
    expect(choices).toEqual(["90d", "Never"]);
    await act(async () => confirm()?.click());
    await until(() => expect(page.sent).toHaveLength(1));
    expect(page.sent).toEqual([{ expiresAt: "2030-04-01T00:00:00.000Z" }]);
    await page.unmount();
    document.body.innerHTML = "";
    vi.useRealTimers();
  });

  it("revokes an expired token from its page, which it lists until then", async () => {
    const lapsed = { ...DEPLOY, expiresAt: "2020-01-01T00:00:00.000Z" };
    const page = await open(`/account/tokens/${TOKEN}`, undefined, lapsed);
    await until(() => expect(page.host.textContent).toContain("Expired"));
    expect(page.button("Extend")).toBeUndefined();
    expect(page.button("Revoke")).toBeDefined();
    await page.unmount();
  });

  it("offers no Extend for a token that never expires", async () => {
    const page = await open(`/account/tokens/${TOKEN}`);
    await until(() => expect(page.host.textContent).toContain("Never"));
    expect(page.button("Extend")).toBeUndefined();
    await page.unmount();
  });

  it("offers nothing to add to a token that follows its owner, and says what it holds", async () => {
    const mine = { ...DEPLOY, grants: [], followsOwner: true };
    const asked = await open(link([`files.write:${UNIT}`]), undefined, mine);
    await until(() => expect(asked.host.textContent).toContain("already has your access"));
    expect(asked.button(/^Add/u)).toBeUndefined();
    await asked.unmount();
    const card = await open(`/account/tokens/${TOKEN}`, undefined, mine);
    await until(() => expect(card.host.textContent).toContain("Same as your account"));
    expect(card.host.textContent).not.toContain("None");
    expect(card.sent).toEqual([]);
    await card.unmount();
    // Revoked, it holds nothing at all: it no longer has the account's access either.
    const revoked = { ...mine, revokedAt: "2026-01-01T00:00:00.000Z" };
    const ended = await open(link([`files.write:${UNIT}`]), undefined, revoked);
    await until(() => expect(ended.host.textContent).toContain("is no longer active"));
    expect(ended.host.textContent).not.toContain("already has your access");
    await ended.unmount();
  });

  it("sets the link's note apart as plain text and adds only the ticked permissions", async () => {
    const page = await open(
      link([`files.write:${UNIT}`, `power.control:${UNIT}`], "<b>Deploy</b> the fix"),
    );
    await until(() => expect(page.button("Add 2 permissions")).toBeDefined());
    expect(page.host.textContent).toContain("Add permissions to Deploy bot?");
    expect(page.host.textContent).toContain("Owner ada");
    const note = page.host.querySelector("figure");
    expect(note?.textContent).toContain("Note from link");
    expect(note?.textContent).toContain("Not written by alloco");
    expect(note?.querySelector("blockquote")?.textContent).toBe("“<b>Deploy</b> the fix”");
    expect(note?.querySelector("b")).toBeNull();
    expect(page.host.textContent).toContain("Edit files and create backups");
    expect(page.host.textContent).toContain("Start, stop, restart and resolve alerts");
    expect(page.host.textContent).toContain("2 selected");

    await act(async () =>
      page.box("Start, stop, restart and resolve alerts on Unknown server")?.click(),
    );
    expect(page.button("Add 1 permission")).toBeDefined();
    expect(page.host.textContent).toContain("1 selected");
    await act(async () => page.box("Edit files and create backups on Unknown server")?.click());
    expect(page.button("Add permissions")?.disabled).toBe(true);
    await act(async () => page.box("Edit files and create backups on Unknown server")?.click());

    await act(async () => page.button("Add 1 permission")?.click());
    await until(() => expect(globalThis.location.search).toBe(""));
    expect(globalThis.location.pathname).toBe(`/account/tokens/${TOKEN}`);
    expect(page.sent).toEqual([
      {
        grants: [
          { scope: `unit:${UNIT}`, permission: "files.read" },
          { scope: `unit:${UNIT}`, permission: "settings.write" },
          { scope: `unit:${UNIT}`, permission: "files.write" },
        ],
      },
    ]);
    await page.unmount();
  });

  it("refuses with an asked permission what came only with it, unless ticked back", async () => {
    const page = await open(link([`console.exec:${UNIT}`]));
    await until(() => expect(page.button("Add 5 permissions")).toBeDefined());
    const exec = () => page.box("Run commands in the container on Unknown server");
    const edit = () => page.box("Edit files and create backups on Unknown server");
    expect(page.host.textContent).toContain("Comes with “Run commands in the container”");
    await act(async () => exec()?.click());
    expect(page.button("Add permissions")?.disabled).toBe(true);
    expect(page.host.textContent).not.toContain("Comes with");
    await act(async () => edit()?.click());
    expect(page.button("Add 1 permission")).toBeDefined();
    expect(page.host.textContent).toContain("1 of 1 picked");
    expect(page.host.textContent).not.toContain("Comes with");
    await act(async () => page.button("Add 1 permission")?.click());
    await until(() => expect(page.sent).toHaveLength(1));
    expect(page.sent).toEqual([
      { grants: [...DEPLOY.grants, { scope: `unit:${UNIT}`, permission: "files.write" }] },
    ]);
    await page.unmount();
  });

  it("folds on a phone only a long page's groups, and none that warns", async () => {
    document.documentElement.dataset["shell"] = "phone";
    const lists = (page: Awaited<ReturnType<typeof open>>) =>
      [...page.host.querySelectorAll("ul[aria-label]")].map((each) =>
        each.getAttribute("aria-label"),
      );
    const short = await open(link([`console.exec:${UNIT}`]));
    await until(() => expect(short.button("Add 5 permissions")).toBeDefined());
    expect(lists(short)).toEqual(["Console", "Files and storage", "Settings"]);
    await short.unmount();
    const asked = ["power.control", "power.update", "servers.delete", "network.manage"];
    const long = await open(
      link(
        [...asked, "network.forward", "members.read", "shares.manage"].map((id) => `${id}:${UNIT}`),
      ),
    );
    await until(() => expect(long.button("Add 7 permissions")).toBeDefined());
    expect(lists(long)).toEqual(["Network"]);
    await long.unmount();
    delete document.documentElement.dataset["shell"];
  });

  it("unticks what needs a permission with it, and ticks what one includes", async () => {
    const page = await open(link([`console.read:${UNIT}`, `console.send:${UNIT}`]));
    await until(() => expect(page.button("Add 2 permissions")).toBeDefined());
    const read = () => page.box("View console and logs on Unknown server");
    const send = () => page.box("Send console commands on Unknown server");
    await act(async () => read()?.click());
    // Sending commands without reading them would bring reading back: both go.
    expect(send()?.getAttribute("aria-checked")).toBe("false");
    expect(page.button("Add permissions")?.disabled).toBe(true);
    await act(async () => send()?.click());
    expect(read()?.getAttribute("aria-checked")).toBe("true");
    expect(page.button("Add 2 permissions")).toBeDefined();
    await act(async () => send()?.click());
    expect(read()?.getAttribute("aria-checked")).toBe("true");
    await act(async () => page.button("Add 1 permission")?.click());
    await until(() => expect(page.sent).toHaveLength(1));
    expect(page.sent).toEqual([
      { grants: [...DEPLOY.grants, { scope: `unit:${UNIT}`, permission: "console.read" }] },
    ]);
    await page.unmount();
  });

  it("shows a permission on a server as what it does there, as it announces it", async () => {
    const page = await open(link([`volumes.manage:${UNIT}`]));
    await until(() => expect(page.button("Add 1 permission")).toBeDefined());
    const shown = page.box("Resize and mount its volumes on Unknown server");
    expect(shown).not.toBeNull();
    expect(shown?.closest("li")?.textContent).toContain("Resize and mount its volumes");
    expect(page.host.textContent).not.toContain("Create, resize and mount volumes");
    await page.unmount();
  });

  it("keeps the floor ticked and locked while anything else on its place is", async () => {
    const page = await open(link([`files.read:${ORG_ID}`, `status.read:${ORG_ID}`]));
    await until(() => expect(page.button("Add 2 permissions")).toBeDefined());
    const status = () => page.box("View status, usage and addresses on Unknown organisation");
    const files = () => page.box("View and download files and backups on Unknown organisation");
    expect(status()?.getAttribute("aria-checked")).toBe("true");
    expect(
      status()?.getAttribute("aria-disabled") ?? status()?.hasAttribute("data-disabled"),
    ).toBeTruthy();
    expect(status()?.closest("li")?.textContent).toContain(
      "Comes with “View and download files and backups” here",
    );
    await act(async () => status()?.click());
    expect(status()?.getAttribute("aria-checked")).toBe("true");
    expect(page.button("Add 2 permissions")).toBeDefined();
    // Alone it sees the place, and may be left out.
    await act(async () => files()?.click());
    expect(page.button("Add 1 permission")).toBeDefined();
    await act(async () => status()?.click());
    expect(status()?.getAttribute("aria-checked")).toBe("false");
    expect(page.button("Add permissions")?.disabled).toBe(true);
    await page.unmount();
  });

  it("shows what comes with the one asked, counts it, and grants the one", async () => {
    const page = await open(link([`console.send:${UNIT}`]));
    await until(() => expect(page.button("Add 2 permissions")).toBeDefined());
    const read = page.box("View console and logs on Unknown server");
    expect(read?.getAttribute("aria-checked")).toBe("true");
    expect(page.host.textContent).toContain("Comes with “Send console commands”");
    await act(async () => page.button("Add 2 permissions")?.click());
    await until(() => expect(page.sent).toHaveLength(1));
    expect(page.sent).toEqual([
      {
        grants: [...DEPLOY.grants, { scope: `unit:${UNIT}`, permission: "console.send" }],
      },
    ]);
    await page.unmount();
  });

  it("lays a role's worth out by place, then by group", async () => {
    // Each where it does anything: on the server, or else on the node.
    const asked = Permissions.PERMISSION_IDS.filter(
      (id) =>
        !Permissions.permissionOf(id).floor &&
        (Permissions.NODE_ONLY.has(id) || Places.reaches(id, "unit")),
    );
    const page = await open(
      link([
        ...asked.map((id) => (Permissions.NODE_ONLY.has(id) ? id : `${id}:${UNIT}`)),
        `power.control:${ORG_ID}`,
      ]),
      undefined,
      { ...DEPLOY, grants: [] },
    );
    // This node refuses its own permissions named `node.`, and what comes only with them. Reading
    // its members comes with managing accounts too, beside what the server and organisation add.
    const added = asked.filter((id) => !id.startsWith("node.")).length + 2;
    await until(() => expect(page.button(`Add ${added} permissions`)).toBeDefined());
    expect(page.host.textContent).not.toContain("Comes with “Give and change access to the node”");
    const places = [...page.host.querySelectorAll("[data-place]")];
    expect(
      places
        .map((each) => each.getAttribute("data-place") ?? "")
        .toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(["Node (all orgs)", "Unknown organisation", "Unknown server"]);
    const server = places.find((each) => each.getAttribute("data-place") === "Unknown server");
    expect(
      [...(server?.querySelectorAll("ul[aria-label]") ?? [])].map((each) =>
        each.getAttribute("aria-label"),
      ),
    ).toEqual(
      Permissions.GROUPS.filter((group) => group.id !== "node").map((group) => group.label),
    );
    await page.unmount();
  });

  it("marks what the token already holds and locks what the owner cannot give", async () => {
    const page = await open(link([`settings.read:${UNIT}`, "node.read", `files.write:${UNIT}`]));
    await until(() => expect(page.host.textContent).toContain("Above your access"));
    expect(page.host.textContent).toContain("Already granted");
    expect(page.host.textContent).toContain("Your account doesn't have this permission.");
    expect(
      page
        .box("View node health, logs and activity on Node (all orgs)")
        ?.getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      page.box("View settings and builds on Unknown server")?.getAttribute("aria-disabled"),
    ).toBe("true");
    expect(page.button("Add 1 permission")).toBeDefined();
    expect(page.host.textContent).toContain("Current permissions");
    await page.unmount();
  });

  it("warns what a permission gives beyond its plain meaning", async () => {
    const page = await open(link([`network.forward:${UNIT}`, `power.control:${UNIT}`]));
    await until(() => expect(page.button("Add 2 permissions")).toBeDefined());
    expect(page.host.textContent).toContain("Connect to private ports");
    expect(page.host.textContent).toContain("Reaches whatever answers there, databases included.");
    expect(page.host.querySelectorAll(".text-warning-foreground")).toHaveLength(1);
    await page.unmount();
  });

  it("says plainly when the node refuses what was picked", async () => {
    const page = await open(link([`files.write:${UNIT}`]), () =>
      json(
        {
          type: "https://alloco.dev/problems/forbidden",
          missing: [{ kind: "permission", permission: "files.write", scope: `unit:${UNIT}` }],
        },
        403,
      ),
    );
    await until(() => expect(page.button("Add 1 permission")).toBeDefined());
    await act(async () => page.button("Add 1 permission")?.click());
    await until(() =>
      expect(page.host.textContent).toContain(
        `Missing “Edit files and create backups” on server ${UNIT}.`,
      ),
    );
    expect(globalThis.location.search).not.toBe("");
    await page.unmount();
  });

  it("refuses a malformed link and a token that is not the person's", async () => {
    const bad = await open(`/account/tokens/${TOKEN}?add=nonsense`);
    await until(() => expect(bad.host.textContent).toContain("This permission link isn't valid"));
    await bad.unmount();
    // Creating servers granted on one server does nothing there, so no link asks it.
    const below = await open(link([`servers.create:${UNIT}`]));
    await until(() => expect(below.host.textContent).toContain("This permission link isn't valid"));
    await below.unmount();
    const theirs = await open("/account/tokens/tok_01kbx6z1yq8wqz3y3m2v9n4t5z?add=node.read");
    await until(() => expect(theirs.host.textContent).toContain("Token not found"));
    expect(theirs.button(/^Add/u)).toBeUndefined();
    await theirs.unmount();
  });
});

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5a";
const ROLE = "rol_01kbx6z1yq8wqz3y3m2v9n4t5r";
const MAY_HOLD = "The token's role here may already give this.";

/**
 * A token following `role` on the organisation, whose roles are listed once `listed` settles,
 * asked for `adds`.
 */
const openOnRole = async (
  role: string,
  {
    listable = true,
    listed,
    adds = [`files.read:${ORG}`, `settings.write:${ORG}`],
  }: {
    readonly listable?: boolean;
    readonly listed?: Promise<void>;
    readonly adds?: ReadonlyArray<string>;
  } = {},
) => {
  const token: Schemas["AgentToken"] = {
    ...DEPLOY,
    grants: [{ scope: `org:${ORG}`, roleId: role }],
  };
  const deployer: Schemas["Role"] = {
    id: ROLE,
    organisationId: ORG,
    name: "Deployer",
    builtIn: false,
    revision: 1,
    holders: 1,
    permissions: ["files.read", "files.write"],
  };
  const sent: Array<unknown> = [];
  const asked = Promise.withResolvers<void>();
  navigate(`/account/tokens/${TOKEN}?${adds.map((add) => `add=${add}`).join("&")}`, {
    replace: true,
  });
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/me/tokens") return json({ cursor: "c1", tokens: [token] });
    if (path === `/v1/me/tokens/${TOKEN}`) {
      sent.push(await request.json());
      return json(token);
    }
    if (path === "/v1/orgs")
      return json({ cursor: "c1", organisations: [{ id: ORG, name: "xpdustry" }] });
    if (path === `/v1/orgs/${ORG}/projects`) return json({ cursor: "c1", projects: [] });
    if (path === `/v1/orgs/${ORG}/roles`) {
      asked.resolve();
      await listed;
      return json({ cursor: "c1", roles: [deployer] });
    }
    if (path === "/v1/checks") {
      return answerChecks(request, (check) => check.action !== "role.list" || listable);
    }
    return json({}, 404);
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <MeContext value={ME}>
          <TokenPage token={TOKEN} />
        </MeContext>
      </QueryClientProvider>,
    ),
  );
  const add = () =>
    [...host.querySelectorAll("button")].find((each) => each.textContent?.startsWith("Add"));
  const row = (label: string) =>
    host.querySelector(`[role=checkbox][aria-label="${label} on xpdustry"]`);
  return {
    host,
    sent,
    add,
    row,
    /** Settles once the page asked for the role list. */
    rolesAsked: asked.promise,
    unmount: () => act(async () => root.unmount()),
  };
};

describe("TokenPage on a token that follows a role", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("counts what the role gives on that scope", async () => {
    const page = await openOnRole(BuiltInRoles.VIEWER_ROLE_ID);
    await until(() => expect(page.host.textContent).toContain("Already granted"));
    expect(page.row("View and download files and backups")?.getAttribute("aria-disabled")).toBe(
      "true",
    );
    await until(() => expect(page.add()?.textContent).toBe("Add 1 permission"));
    expect(page.host.textContent).not.toContain(MAY_HOLD);
    await page.unmount();
  });

  it("says the role may already give it, never that it does not, under a role this person cannot read", async () => {
    const page = await openOnRole(ROLE, { listable: false });
    await until(() => expect(page.host.textContent).toContain(MAY_HOLD));
    expect(page.host.textContent).not.toContain("Already granted");
    await page.unmount();
  });

  it("cannot be confirmed before the roles are read", async () => {
    const listed = Promise.withResolvers<void>();
    const page = await openOnRole(ROLE, { listed: listed.promise });
    await act(async () => page.rolesAsked);
    await delivered();
    expect(page.host.textContent).not.toContain(MAY_HOLD);
    expect(page.add()?.disabled).toBe(true);
    await act(async () => listed.resolve());
    await until(() => expect(page.host.textContent).toContain("Already granted"));
    // Deployer gives files and no settings: once read, the role answers every row, and editing
    // settings comes with reading them.
    expect(page.add()?.textContent).toBe("Add 2 permissions");
    expect(page.host.textContent).not.toContain(MAY_HOLD);
    await page.unmount();
  });

  it("cannot be confirmed while one row still waits on the role, whatever the others say", async () => {
    const listed = Promise.withResolvers<void>();
    const page = await openOnRole(ROLE, {
      listed: listed.promise,
      adds: [`settings.write:${ORG}`, `files.read:${UNIT}`],
    });
    await act(async () => page.rolesAsked);
    await until(() =>
      expect(
        page.host
          .querySelector(
            '[role=checkbox][aria-label="View and download files and backups on Unknown server"]',
          )
          ?.getAttribute("aria-checked"),
      ).toBe("true"),
    );
    // Whether the role already edits settings is still unknown, so nothing may be sent yet.
    expect(page.row("Edit settings")?.getAttribute("aria-disabled")).toBe("true");
    expect(page.add()?.disabled).toBe(true);
    await act(async () => listed.resolve());
    await until(() => expect(page.add()?.textContent).toBe("Add 3 permissions"));
    await page.unmount();
  });
});

describe("TokenPage over the places that hold the one asked", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("counts a permission on the organisation as held on a server in it", async () => {
    const org = "org_01kbx6z1yq8wqz3y3m2v9n4t5c";
    const project = "prj_01kbx6z1yq8wqz3y3m2v9n4t5f";
    const token = {
      ...DEPLOY,
      grants: [{ scope: `org:${org}`, permission: "files.write" }],
    };
    navigate(`/account/tokens/${TOKEN}?add=files.read:${UNIT}&add=power.control:${UNIT}`, {
      replace: true,
    });
    vi.stubGlobal("fetch", async (request: Request) => {
      const path = new URL(request.url).pathname;
      if (path === "/v1/me/tokens") return json({ cursor: "c1", tokens: [token] });
      if (path === "/v1/orgs") {
        return json({ cursor: "c1", organisations: [{ id: org, name: "xpdustry" }] });
      }
      if (path === `/v1/orgs/${org}/projects`) {
        return json({
          cursor: "c1",
          projects: [{ id: project, organisationId: org, name: "games" }],
        });
      }
      if (path === `/v1/projects/${project}/units`) {
        return json({ cursor: "c1", units: [{ id: UNIT, projectId: project, name: "lobby" }] });
      }
      if (path === "/v1/checks") return answerChecks(request, () => true);
      return json({}, 404);
    });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () =>
      root.render(
        <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
          <MeContext value={ME}>
            <TokenPage token={TOKEN} />
          </MeContext>
        </QueryClientProvider>,
      ),
    );
    await until(() => expect(host.textContent).toContain("xpdustry › games › lobby"));
    await until(() => expect(host.textContent).toContain("Already granted"));
    expect(host.textContent).toContain("Add 1 permission");
    await act(async () => root.unmount());
  });

  const PROJECT = "prj_01kbx6z1yq8wqz3y3m2v9n4t5f";

  const LOBBY = { id: UNIT, projectId: PROJECT, name: "lobby" };

  /**
   * Asks for `adds` for a token holding `grants`, while the servers wait for `served` and then
   * answer with `units`, or fail while `failing` says so, as the checks do while `refusing` does. The lobby is the one server in the
   * organisation's one project. `client` may come warm with lists read earlier.
   */
  const openPlaced = async (
    adds: ReadonlyArray<string>,
    served: Promise<void>,
    grants: Schemas["AgentToken"]["grants"] = [],
    {
      failing = () => false,
      refusing = () => false,
      units = [LOBBY],
      client = createQueryClient({ retryDelay: 0 }),
    }: {
      readonly failing?: () => boolean;
      readonly refusing?: () => boolean;
      readonly units?: ReadonlyArray<typeof LOBBY>;
      readonly client?: ReturnType<typeof createQueryClient>;
    } = {},
  ) => {
    navigate(`/account/tokens/${TOKEN}?${adds.map((add) => `add=${add}`).join("&")}`, {
      replace: true,
    });
    const sent: Array<unknown> = [];
    let checked = 0;
    vi.stubGlobal("fetch", async (request: Request) => {
      const path = new URL(request.url).pathname;
      if (path === "/v1/me/tokens") return json({ cursor: "c1", tokens: [{ ...DEPLOY, grants }] });
      if (path === `/v1/me/tokens/${TOKEN}`) {
        sent.push(await request.json());
        return json(DEPLOY);
      }
      if (path === "/v1/orgs") {
        return json({ cursor: "c1", organisations: [{ id: ORG, name: "xpdustry" }] });
      }
      if (path === `/v1/orgs/${ORG}/projects`) {
        return json({
          cursor: "c1",
          projects: [{ id: PROJECT, organisationId: ORG, name: "games" }],
        });
      }
      if (path === `/v1/projects/${PROJECT}/units`) {
        await served;
        if (failing()) return json({ title: "Service unavailable" }, 503);
        return json({ cursor: "c1", units });
      }
      if (path === `/v1/orgs/${ORG}/roles`) return json({ cursor: "c1", roles: [] });
      if (path === "/v1/checks") {
        checked += 1;
        if (refusing()) return json({ title: "Service unavailable" }, 503);
        return answerChecks(request, () => true);
      }
      return json({}, 404);
    });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <MeContext value={ME}>
            <TokenPage token={TOKEN} />
          </MeContext>
        </QueryClientProvider>,
      ),
    );
    const box = (label: string) =>
      host.querySelector<HTMLElement>(`[role=checkbox][aria-label^="${label}"]`);
    const add = () =>
      [...host.querySelectorAll("button")].find((each) => each.textContent?.startsWith("Add"));
    const button = (name: string) =>
      [...host.querySelectorAll("button")].find((each) => each.textContent?.trim() === name);
    return {
      host,
      sent,
      box,
      add,
      button,
      checked: () => checked,
      unmount: () => act(async () => root.unmount()),
    };
  };

  const locked = (box: HTMLElement | null) => box?.getAttribute("aria-disabled") === "true";

  it("holds every row until it knows the server is in the organisation", async () => {
    const served = Promise.withResolvers<void>();
    const page = await openPlaced([`files.read:${ORG}`, `status.read:${UNIT}`], served.promise);
    await until(() => expect(page.checked()).toBeGreaterThan(0));
    await delivered();
    await delivered();
    // The checks answered, but not where the server is: files on the organisation would bring
    // the floor on it whatever its box says, so nothing may be picked yet.
    const status = page.box("View status, usage and addresses");
    expect(status?.getAttribute("aria-checked")).toBe("false");
    expect(locked(status)).toBe(true);
    expect(locked(page.box("View and download files and backups"))).toBe(true);
    expect(page.add()?.disabled).toBe(true);
    await act(async () => served.resolve());
    await until(() => expect(page.host.textContent).toContain("xpdustry › games › lobby"));
    await until(() => expect(page.add()?.textContent).toBe("Add 2 permissions"));
    const placed = page.box("View status, usage and addresses on xpdustry › games › lobby");
    expect(placed?.getAttribute("aria-checked")).toBe("true");
    expect(locked(placed)).toBe(true);
    expect(placed?.closest("li")?.textContent).toContain(
      "Comes with “View and download files and backups” on xpdustry",
    );
    await page.unmount();
  });

  it("offers no floor the token holds through the organisation before it knows the server is in it", async () => {
    const served = Promise.withResolvers<void>();
    const page = await openPlaced([`status.read:${UNIT}`], served.promise, [
      { scope: `org:${ORG}`, permission: "files.read" },
    ]);
    await until(() => expect(page.checked()).toBeGreaterThan(0));
    await delivered();
    await delivered();
    expect(page.box("View status, usage and addresses")?.getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(page.add()?.disabled).toBe(true);
    await act(async () => served.resolve());
    await until(() => expect(page.host.textContent).toContain("Already granted"));
    expect(page.add()?.disabled).toBe(true);
    await page.unmount();
  });

  it("settles a server it can never place as unknown, and lets it be picked", async () => {
    const gone = "unt_01kbx6z1yq8wqz3y3m2v9n4t5z";
    const page = await openPlaced([`files.read:${ORG}`, `status.read:${gone}`], Promise.resolve());
    await until(() => expect(page.add()?.textContent).toBe("Add 2 permissions"));
    const status = page.box("View status, usage and addresses on Unknown server");
    expect(status?.getAttribute("aria-checked")).toBe("true");
    expect(locked(status)).toBe(false);
    await act(async () => status?.click());
    expect(page.add()?.textContent).toBe("Add 1 permission");
    await page.unmount();
  });
  it("holds every row while the servers fail to list, says so, and settles once they answer", async () => {
    let down = true;
    const page = await openPlaced(
      [`files.read:${ORG}`, `status.read:${UNIT}`],
      Promise.resolve(),
      [],
      {
        failing: () => down,
      },
    );
    await until(() => expect(page.button("Try again")).toBeDefined());
    // A list that failed said nothing of where the server is: it is not unknown, only unread.
    expect(page.host.textContent).not.toContain("Unknown server");
    expect(page.host.querySelector("[role=alert]")).not.toBeNull();
    expect(locked(page.box("View status, usage and addresses"))).toBe(true);
    expect(locked(page.box("View and download files and backups"))).toBe(true);
    expect(page.add()?.disabled).toBe(true);
    down = false;
    await act(async () => page.button("Try again")?.click());
    await until(() => expect(page.host.textContent).toContain("xpdustry › games › lobby"));
    await until(() => expect(page.add()?.textContent).toBe("Add 2 permissions"));
    expect(page.host.querySelector("[role=alert]")).toBeNull();
    await page.unmount();
  });

  it("does not take a server missing from lists read earlier as unknown while they are read again", async () => {
    const client = createQueryClient({ retryDelay: 0 });
    client.setQueryData(keys.orgs, {
      cursor: "c1",
      organisations: [{ id: ORG, name: "xpdustry" }],
    });
    client.setQueryData(keys.projects(ORG), {
      cursor: "c1",
      projects: [{ id: PROJECT, organisationId: ORG, name: "games" }],
    });
    client.setQueryData(keys.units(PROJECT), { cursor: "c1", units: [] });
    const served = Promise.withResolvers<void>();
    const page = await openPlaced(
      [`files.read:${ORG}`, `status.read:${UNIT}`],
      served.promise,
      [],
      {
        client,
      },
    );
    await until(() => expect(page.checked()).toBeGreaterThan(0));
    await delivered();
    await delivered();
    expect(page.host.textContent).not.toContain("Unknown server");
    expect(locked(page.box("View status, usage and addresses"))).toBe(true);
    expect(page.add()?.disabled).toBe(true);
    await act(async () => served.resolve());
    await until(() => expect(page.host.textContent).toContain("xpdustry › games › lobby"));
    await until(() => expect(page.add()?.textContent).toBe("Add 2 permissions"));
    expect(locked(page.box("View status, usage and addresses on xpdustry › games › lobby"))).toBe(
      true,
    );
    await page.unmount();
  });

  it("locks a server's permission while the same one on its organisation is ticked, and frees it with it", async () => {
    const page = await openPlaced([`files.read:${ORG}`, `files.read:${UNIT}`], Promise.resolve());
    await until(() => expect(page.add()?.textContent).toBe("Add 2 permissions"));
    const onOrg = () => page.box("View and download files and backups on xpdustry");
    const onServer = () =>
      page.box("View and download files and backups on xpdustry › games › lobby");
    expect(onServer()?.getAttribute("aria-checked")).toBe("true");
    expect(locked(onServer())).toBe(true);
    expect(onServer()?.closest("li")?.textContent).toContain(
      "Comes with “View and download files and backups” on xpdustry",
    );
    // Unticked, the organisation's grant would still read the server's files.
    await act(async () => onServer()?.click());
    expect(onServer()?.getAttribute("aria-checked")).toBe("true");
    expect(page.add()?.textContent).toBe("Add 2 permissions");
    await act(async () => onOrg()?.click());
    expect(locked(onServer())).toBe(false);
    expect(onServer()?.getAttribute("aria-checked")).toBe("true");
    expect(page.add()?.textContent).toBe("Add 1 permission");
    await act(async () => onServer()?.click());
    expect(onServer()?.getAttribute("aria-checked")).toBe("false");
    expect(page.add()?.disabled).toBe(true);
    await act(async () => onOrg()?.click());
    expect(onServer()?.getAttribute("aria-checked")).toBe("true");
    expect(locked(onServer())).toBe(true);
    // The server's was unticked, and the organisation's grant reads its files: only that is sent.
    await act(async () => page.add()?.click());
    await until(() => expect(page.sent).toHaveLength(1));
    expect(page.sent).toEqual([{ grants: [{ scope: `org:${ORG}`, permission: "files.read" }] }]);
    await page.unmount();
  });

  it("lets an organisation's floor be declined beside a server asked inside it", async () => {
    const page = await openPlaced([`status.read:${ORG}`, `files.read:${UNIT}`], Promise.resolve());
    await until(() => expect(page.add()?.textContent).toBe("Add 2 permissions"));
    const status = () => page.box("View status, usage and addresses on xpdustry");
    // Reading the lobby's files shows the organisation, not its other servers: this row would.
    expect(status()?.getAttribute("aria-checked")).toBe("true");
    expect(locked(status())).toBe(false);
    await act(async () => status()?.click());
    expect(status()?.getAttribute("aria-checked")).toBe("false");
    expect(page.add()?.textContent).toBe("Add 1 permission");
    await act(async () => page.add()?.click());
    await until(() => expect(page.sent).toHaveLength(1));
    expect(page.sent).toEqual([{ grants: [{ scope: `unit:${UNIT}`, permission: "files.read" }] }]);
    await page.unmount();
  });

  it("offers an organisation's floor to a token that holds something on one server only", async () => {
    const page = await openPlaced([`status.read:${ORG}`], Promise.resolve(), [
      { scope: `unit:${UNIT}`, permission: "console.read" },
    ]);
    await until(() => expect(page.add()?.textContent).toBe("Add 1 permission"));
    const addresses = page.box("View status, usage and addresses on xpdustry");
    expect(addresses?.closest("li")?.textContent).not.toContain("Already granted");
    expect(locked(addresses)).toBe(false);
    await page.unmount();
  });

  it("says when the checks fail, and holds every row until they answer", async () => {
    let down = true;
    const page = await openPlaced([`files.read:${ORG}`], Promise.resolve(), [], {
      refusing: () => down,
    });
    await until(() => expect(page.host.textContent).toContain("Couldn't check what you can give"));
    expect(locked(page.box("View and download files and backups"))).toBe(true);
    expect(page.add()?.disabled).toBe(true);
    down = false;
    await act(async () => page.button("Try again")?.click());
    await until(() => expect(page.add()?.textContent).toBe("Add 1 permission"));
    await page.unmount();
  });

  it("checks again every row whose check failed, not only the first", async () => {
    let down = true;
    const page = await openPlaced(
      [`files.read:${ORG}`, `settings.read:${ORG}`],
      Promise.resolve(),
      [],
      {
        refusing: () => down,
      },
    );
    await until(() => expect(page.host.textContent).toContain("Couldn't check what you can give"));
    down = false;
    await act(async () => page.button("Try again")?.click());
    await until(() => expect(page.add()?.textContent).toBe("Add 2 permissions"));
    expect(page.host.textContent).not.toContain("Couldn't check what you can give");
    await page.unmount();
  });
});
