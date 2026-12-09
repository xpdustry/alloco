import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { navigate } from "../navigation/router.ts";
import { TokenPage } from "./TokenPage.tsx";

declare global {
  // React reads this global to know it runs under a test.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const TOKEN = "tok_01kbx6z1yq8wqz3y3m2v9n4t5e";
const UNIT = "unt_01kbx6z1yq8wqz3y3m2v9n4t5d";

const NONE: Schemas["Levels"] = {
  console: "none",
  power: "none",
  data: "none",
  config: "none",
  network: "none",
  access: "none",
  node: "none",
};

const ME: Schemas["Me"] = {
  cursor: "c1",
  person: { id: "per_01kbx6z1yq8wqz3y3m2v9n4t5f", username: "ada" },
  sessionId: "ses_01kbx6z1yq8wqz3y3m2v9n4t5g",
  tokenId: null,
  node: NONE,
};

const HELD: Schemas["TokenGrant"] = { scope: `unit:${UNIT}`, category: "data", level: "read" };

const DEPLOY: Schemas["AgentToken"] = {
  id: TOKEN,
  name: "Deploy bot",
  ownerId: ME.person.id,
  grants: [HELD],
  createdAt: "2026-12-01T00:00:00.000Z",
  lastUsedAt: null,
  expiresAt: null,
  revokedAt: null,
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const until = (seen: () => void) =>
  act(async () => {
    await vi.waitFor(seen);
  });

/** Opens `url` on a node holding the person's one token; answers the PATCH with `patched`. */
const open = async (url: string, patched: (body: unknown) => Response) => {
  navigate(url, { replace: true });
  const sent: Array<unknown> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/me/tokens") return json({ cursor: "c1", tokens: [DEPLOY] });
    if (path === `/v1/me/tokens/${TOKEN}` && request.method === "PATCH") {
      const body: unknown = await request.json();
      sent.push(body);
      return patched(body);
    }
    if (path === "/v1/orgs") return json({ cursor: "c1", organisations: [] });
    if (path === "/v1/checks") {
      const body: { readonly checks: ReadonlyArray<unknown> } = await request.json();
      const allow = { status: "allow", reason: null, missing: [], extendUrl: null };
      return json({ cursor: "c1", decisions: body.checks.map(() => allow) });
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
  const button = (name: string) =>
    [...host.querySelectorAll("button")].find((each) => each.textContent?.trim() === name);
  return {
    host,
    sent,
    button,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
};

const LINK = `/account/tokens/${TOKEN}?add=data:write:${UNIT}&add=node:read&reason=${encodeURIComponent("<b>Deploy</b> the fix")}`;

describe("TokenPage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows what a link adds, the agent's reason as plain text, and confirms it whole", async () => {
    const page = await open(LINK, () => json(DEPLOY));
    await until(() => expect(page.host.textContent).toContain("Add permissions to Deploy bot?"));
    expect(page.host.textContent).toContain("Reason written by the agent");
    expect(page.host.textContent).toContain("<b>Deploy</b> the fix");
    expect(page.host.querySelector("blockquote b")).toBeNull();
    expect(page.host.textContent).toContain("Raised from read");
    expect(page.host.textContent).toContain("The whole node");
    await act(async () => page.button("Confirm")?.click());
    await until(() => expect(globalThis.location.search).toBe(""));
    expect(globalThis.location.pathname).toBe(`/account/tokens/${TOKEN}`);
    expect(page.sent).toEqual([
      {
        grants: [
          { scope: `unit:${UNIT}`, category: "data", level: "write" },
          { scope: "node", category: "node", level: "read" },
        ],
      },
    ]);
    await page.unmount();
  });

  it("says plainly when the owner cannot give what is asked", async () => {
    const page = await open(LINK, () =>
      json(
        {
          type: "https://alloco.dev/problems/forbidden",
          missing: [{ kind: "level", category: "node", level: "read", scope: "node" }],
        },
        403,
      ),
    );
    await until(() => expect(page.button("Confirm")).toBeDefined());
    await act(async () => page.button("Confirm")?.click());
    await until(() =>
      expect(page.host.textContent).toContain("Requires Node read permission on the node."),
    );
    expect(globalThis.location.search).not.toBe("");
    await page.unmount();
  });

  it("refuses a link for a token that is not the person's", async () => {
    const page = await open(`/account/tokens/tok_01kbx6z1yq8wqz3y3m2v9n4t5z?add=node:read`, () =>
      json(DEPLOY),
    );
    await until(() =>
      expect(page.host.textContent).toContain("This link is not valid for your account"),
    );
    expect(page.button("Confirm")).toBeUndefined();
    await page.unmount();
  });
});
