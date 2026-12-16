import { BuiltInRoles } from "@alloco/contract/pure";
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { navigate } from "../navigation/router.ts";
import { answerChecks, delivered, json, until } from "../test/dom.ts";
import { ADA as ME } from "../test/fixtures.ts";
import { TokenPage } from "./TokenPage.tsx";

const TOKEN = "tok_01kbx6z1yq8wqz3y3m2v9n4t5e";
const UNIT = "unt_01kbx6z1yq8wqz3y3m2v9n4t5d";

const DEPLOY: Schemas["AgentToken"] = {
  id: TOKEN,
  name: "Deploy bot",
  ownerId: ME.person.id,
  grants: [
    { scope: `unit:${UNIT}`, category: "data", level: "read" },
    { scope: `unit:${UNIT}`, category: "config", level: "write" },
  ],
  followsOwner: false,
  createdAt: "2026-12-01T00:00:00.000Z",
  lastUsedAt: null,
  expiresAt: null,
  revokedAt: null,
};

interface Check {
  readonly targets: { readonly grants?: ReadonlyArray<{ readonly category: string }> };
}

/**
 * Opens `url` on a node holding the person's one token. The owner holds nothing of the Node
 * category, so a check that would hand one out is denied; the PATCH is answered with `patched`.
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
          check.targets.grants?.some((grant) => grant.category === "node") === true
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

  it("offers nothing to add to a token that follows its owner, and says what it holds", async () => {
    const mine = { ...DEPLOY, grants: [], followsOwner: true };
    const asked = await open(link([`data:write:${UNIT}`]), undefined, mine);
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
    const ended = await open(link([`data:write:${UNIT}`]), undefined, revoked);
    await until(() => expect(ended.host.textContent).toContain("is no longer active"));
    expect(ended.host.textContent).not.toContain("already has your access");
    await ended.unmount();
  });

  it("sets the link's note apart as plain text and adds only the ticked permissions", async () => {
    const page = await open(
      link([`data:write:${UNIT}`, `power:write:${UNIT}`], "<b>Deploy</b> the fix"),
    );
    await until(() => expect(page.button("Add 2 permissions")).toBeDefined());
    expect(page.host.textContent).toContain("Add permissions to Deploy bot?");
    expect(page.host.textContent).toContain("Owner ada");
    const note = page.host.querySelector("figure");
    expect(note?.textContent).toContain("Note from link");
    expect(note?.textContent).toContain("Not written by alloco");
    expect(note?.querySelector("blockquote")?.textContent).toBe("“<b>Deploy</b> the fix”");
    expect(note?.querySelector("b")).toBeNull();
    expect(page.host.textContent).toContain("Read→Write");
    expect(page.host.textContent).toContain("None→Write");
    expect(page.host.textContent).toContain("2 selected");

    await act(async () => page.box("Power write on Unknown server")?.click());
    expect(page.button("Add 1 permission")).toBeDefined();
    expect(page.host.textContent).toContain("1 selected");
    await act(async () => page.box("Data write on Unknown server")?.click());
    expect(page.button("Add permissions")?.disabled).toBe(true);
    await act(async () => page.box("Data write on Unknown server")?.click());

    await act(async () => page.button("Add 1 permission")?.click());
    await until(() => expect(globalThis.location.search).toBe(""));
    expect(globalThis.location.pathname).toBe(`/account/tokens/${TOKEN}`);
    expect(page.sent).toEqual([
      {
        grants: [
          { scope: `unit:${UNIT}`, category: "config", level: "write" },
          { scope: `unit:${UNIT}`, category: "data", level: "write" },
        ],
      },
    ]);
    await page.unmount();
  });

  it("marks what the token already holds and locks what the owner cannot give", async () => {
    const page = await open(link([`config:read:${UNIT}`, "node:read", `data:write:${UNIT}`]));
    await until(() => expect(page.host.textContent).toContain("Above your access"));
    expect(page.host.textContent).toContain("Already granted");
    expect(page.host.textContent).toContain("Your account doesn't have this permission.");
    expect(page.box("Node read on Node (all orgs)")?.getAttribute("aria-disabled")).toBe("true");
    expect(page.box("Config read on Unknown server")?.getAttribute("aria-disabled")).toBe("true");
    expect(page.button("Add 1 permission")).toBeDefined();
    expect(page.host.textContent).toContain("Current permissions");
    await page.unmount();
  });

  it("warns what a permission gives beyond its plain meaning", async () => {
    const page = await open(link([`network:write:${UNIT}`, `power:write:${UNIT}`]));
    await until(() => expect(page.button("Add 2 permissions")).toBeDefined());
    expect(page.host.textContent).toContain(
      "Manage ports and domains, and connect to private ports",
    );
    expect(page.host.textContent).toContain(
      "Connecting to a private port reaches whatever answers there, databases included.",
    );
    expect(page.host.querySelectorAll(".text-warning-foreground")).toHaveLength(1);
    await page.unmount();
  });

  it("says plainly when the node refuses what was picked", async () => {
    const page = await open(link([`data:write:${UNIT}`]), () =>
      json(
        {
          type: "https://alloco.dev/problems/forbidden",
          missing: [{ kind: "level", category: "data", level: "write", scope: `unit:${UNIT}` }],
        },
        403,
      ),
    );
    await until(() => expect(page.button("Add 1 permission")).toBeDefined());
    await act(async () => page.button("Add 1 permission")?.click());
    await until(() =>
      expect(page.host.textContent).toContain(`Missing Data write on server ${UNIT}.`),
    );
    expect(globalThis.location.search).not.toBe("");
    await page.unmount();
  });

  it("refuses a malformed link and a token that is not the person's", async () => {
    const bad = await open(`/account/tokens/${TOKEN}?add=nonsense`);
    await until(() => expect(bad.host.textContent).toContain("This permission link isn't valid"));
    await bad.unmount();
    const theirs = await open("/account/tokens/tok_01kbx6z1yq8wqz3y3m2v9n4t5z?add=node:read");
    await until(() => expect(theirs.host.textContent).toContain("Token not found"));
    expect(theirs.button(/^Add/u)).toBeUndefined();
    await theirs.unmount();
  });
});

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5a";
const ROLE = "rol_01kbx6z1yq8wqz3y3m2v9n4t5r";

/** A token following `role` on the organisation, whose roles are listed once `listed` settles. */
const openOnRole = async (
  role: string,
  {
    listable = true,
    listed,
  }: { readonly listable?: boolean; readonly listed?: Promise<void> } = {},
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
    levels: { ...ME.node, data: "write" },
  };
  const sent: Array<unknown> = [];
  const asked = Promise.withResolvers<void>();
  navigate(`/account/tokens/${TOKEN}?add=data:read:${ORG}&add=config:write:${ORG}`, {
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
  const change = (from: string) => host.querySelector(`[aria-label^="${from} to "]`);
  return {
    host,
    sent,
    add,
    change,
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
    expect(page.change("Read")?.getAttribute("aria-label")).toBe("Read to Write");
    expect(page.change("None")).toBeNull();
    await page.unmount();
  });

  it("says Unknown, never None, under a role this person cannot read", async () => {
    const page = await openOnRole(ROLE, { listable: false });
    await until(() => expect(page.change("Unknown")).not.toBeNull());
    expect(page.change("None")).toBeNull();
    await page.unmount();
  });

  it("cannot be confirmed before the roles are read", async () => {
    // Fable 7: confirmed early, it stored a level the role already gives.
    const listed = Promise.withResolvers<void>();
    const page = await openOnRole(ROLE, { listed: listed.promise });
    await act(async () => page.rolesAsked);
    await delivered();
    expect(page.change("Unknown")).toBeNull();
    expect(page.add()?.disabled).toBe(true);
    await act(async () => listed.resolve());
    await until(() => expect(page.host.textContent).toContain("Already granted"));
    // Deployer gives Data write and no Config: once read, the role answers both rows.
    expect(page.change("None")?.getAttribute("aria-label")).toBe("None to Write");
    expect(page.change("Unknown")).toBeNull();
    await page.unmount();
  });
});

describe("TokenPage over the places that hold the one asked", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("counts a level on the organisation as held on a server in it", async () => {
    const org = "org_01kbx6z1yq8wqz3y3m2v9n4t5c";
    const project = "prj_01kbx6z1yq8wqz3y3m2v9n4t5f";
    const token = {
      ...DEPLOY,
      grants: [{ scope: `org:${org}`, category: "data", level: "write" }],
    };
    navigate(`/account/tokens/${TOKEN}?add=data:write:${UNIT}&add=power:write:${UNIT}`, {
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
    expect(host.querySelectorAll('[aria-label^="None to "]')).toHaveLength(1);
    expect(host.textContent).toContain("Add 1 permission");
    await act(async () => root.unmount());
  });
});
