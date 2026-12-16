import { BuiltInRoles } from "@alloco/contract/pure";
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { answerChecks, json, until } from "../test/dom.ts";
import { ADA as ME } from "../test/fixtures.ts";
import { ConnectPage } from "./ConnectPage.tsx";

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5a";
const TOKEN = "tok_01kbx6z1yq8wqz3y3m2v9n4t5e";
const CODE = "BCDF-GHJK";

/** `orgsHeld` holds the organisations until it settles; `org` is the one the page was opened in. */
const open = async ({
  org = ORG,
  orgsHeld,
  node = ME.node,
}: {
  readonly org?: string | null;
  readonly orgsHeld?: Promise<void>;
  readonly node?: typeof ME.node;
} = {}) => {
  const decided: Array<{ readonly path: string; readonly body: unknown }> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/orgs") {
      await orgsHeld;
      return json({ cursor: "c1", organisations: [{ id: ORG, name: "xpdustry" }] });
    }
    if (path === `/v1/orgs/${ORG}/projects`) return json({ cursor: "c1", projects: [] });
    if (path === `/v1/orgs/${ORG}/roles`) return json({ cursor: "c1", roles: [] });
    if (path === "/v1/checks") {
      return answerChecks(request, () => true);
    }
    if (path === "/v1/me/pairings/preview") {
      const body: { readonly code: string } = await request.json();
      return body.code === CODE
        ? json({
            name: "mcp@laptop",
            address: "198.51.100.7",
            requestedAt: "2026-12-13T10:00:00.000Z",
            expiresAt: "2026-12-13T10:10:00.000Z",
          })
        : json({ title: "Resource not found", status: 404, id: "pairing" }, 404);
    }
    if (path.startsWith("/v1/me/pairings/")) {
      decided.push({ path, body: await request.json() });
      return path.endsWith("deny")
        ? new Response(null, { status: 204 })
        : json({ id: TOKEN, name: "mcp@laptop" }, 201);
    }
    return json({}, 404);
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <MeContext value={{ ...ME, node }}>
          <ConnectPage org={org} />
        </MeContext>
      </QueryClientProvider>,
    ),
  );
  const button = (name: string) =>
    [...document.body.querySelectorAll("button")].find((each) => each.textContent?.trim() === name);
  const enter = async (code: string) => {
    const input = document.body.querySelector("input");
    if (input === null) throw new Error("the page has no code field");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, code);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Continue")?.click());
  };
  const unmount = () => act(async () => root.unmount());
  return { decided, button, enter, unmount };
};

describe("Connect an agent", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("grants nothing until the owner approves, then says there is nothing to copy", async () => {
    const page = await open();
    expect(document.body.textContent).toContain("alloco mcp setup --url");
    await page.enter(CODE);
    await until(() => expect(page.button("Approve")?.disabled).toBe(false));
    expect(document.body.textContent).toContain("Connect mcp@laptop?");
    expect(document.body.textContent).toContain("198.51.100.7");
    expect(page.decided).toEqual([]);

    await act(async () => page.button("Approve")?.click());
    await until(() => expect(document.body.textContent).toContain("mcp@laptop is approved"));
    expect(page.decided).toHaveLength(1);
    expect(page.decided[0]).toMatchObject({
      path: "/v1/me/pairings/approve",
      body: { code: CODE, token: { name: "mcp@laptop", expiresAt: expect.any(String) } },
    });
    expect(document.body.textContent).toContain("nothing to copy");
    await page.unmount();
  });

  // Without one, it would start on Node Viewer; with one remembered from the last visit, it would
  // approve an organisation it cannot name yet.
  it.each([
    ["without an organisation", null],
    ["with the organisation visited last", ORG],
  ])("waits for the organisations before it picks where the agent starts, %s", async (_, org) => {
    const orgs = Promise.withResolvers<void>();
    const page = await open({
      org,
      orgsHeld: orgs.promise,
      node: { ...ME.node, power: "read", network: "read", node: "read" },
    });
    await page.enter(CODE);
    await until(() => expect(document.body.textContent).toContain("Connect mcp@laptop?"));
    expect(page.button("Approve")).toBeUndefined();
    await act(async () => orgs.resolve());
    await until(() => expect(page.button("Approve")?.disabled).toBe(false));
    await act(async () => page.button("Approve")?.click());
    await until(() => expect(page.decided).toHaveLength(1));
    expect(page.decided[0]).toMatchObject({
      body: { token: { grants: [{ scope: `org:${ORG}`, roleId: BuiltInRoles.VIEWER_ROLE_ID }] } },
    });
    await page.unmount();
  });

  it("denies without minting", async () => {
    const page = await open();
    await page.enter(CODE);
    await until(() => expect(page.button("Deny")).toBeDefined());
    await act(async () => page.button("Deny")?.click());
    await until(() => expect(page.button("Deny")).toBeUndefined());
    expect(page.decided).toEqual([{ path: "/v1/me/pairings/deny", body: { code: CODE } }]);
    await page.unmount();
  });

  it("says what to do about a code that doesn't work", async () => {
    const page = await open();
    await page.enter("ZZZZ-ZZZZ");
    await until(() => expect(document.body.textContent).toContain("This code doesn't work"));
    expect(page.button("Approve")).toBeUndefined();
    await page.unmount();
  });
});
