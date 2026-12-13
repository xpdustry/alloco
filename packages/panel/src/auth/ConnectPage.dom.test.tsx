import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { ConnectPage } from "./ConnectPage.tsx";

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5a";
const TOKEN = "tok_01kbx6z1yq8wqz3y3m2v9n4t5e";
const CODE = "BCDF-GHJK";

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

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const until = (seen: () => void) =>
  act(async () => {
    await vi.waitFor(seen);
  });

const open = async () => {
  const decided: Array<{ readonly path: string; readonly body: unknown }> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/orgs") {
      return json({ cursor: "c1", organisations: [{ id: ORG, name: "xpdustry" }] });
    }
    if (path === `/v1/orgs/${ORG}/projects`) return json({ cursor: "c1", projects: [] });
    if (path === `/v1/orgs/${ORG}/roles`) return json({ cursor: "c1", roles: [] });
    if (path === "/v1/checks") {
      const body: { readonly checks: ReadonlyArray<unknown> } = await request.json();
      const decision = { status: "allow", reason: null, missing: [], extendUrl: null };
      return json({ cursor: "c1", decisions: body.checks.map(() => decision) });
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
        <MeContext value={ME}>
          <ConnectPage org={ORG} />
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
