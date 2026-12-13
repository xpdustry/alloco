import { QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { AcceptInvite, InviteSignUp } from "./Invite.tsx";

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5a";
const P1 = "prj_01kbx6z1yq8wqz3y3m2v9n4t51";
const P2 = "prj_01kbx6z1yq8wqz3y3m2v9n4t52";
const U1 = "uni_01kbx6z1yq8wqz3y3m2v9n4t51";
const CODE = "inv_01kbx6z1yq8wqz3y3m2v9n4t5a.secret";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const until = (seen: () => void) =>
  act(async () => {
    await vi.waitFor(seen);
  });

const mountInvite = async (
  ui: ReactNode,
  preview: Schemas["InvitePreview"],
  onAccept?: (body: Record<string, unknown>) => void,
) => {
  globalThis.history.replaceState(null, "", `/invite?code=${encodeURIComponent(CODE)}`);
  vi.stubGlobal("fetch", async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname === "/v1/invites/preview") {
      return json(preview);
    }
    if (url.pathname === "/v1/me/invites/accept" && request.method === "POST") {
      const body: Record<string, unknown> = await request.json();
      onAccept?.(body);
      return json({
        id: "mem_01kbx6z1yq8wqz3y3m2v9n4t5a",
        person: { id: "per_01kbx6z1yq8wqz3y3m2v9n4t5f", username: "ada" },
        roleId: "operator",
        scope: preview.scope,
        createdAt: "2026-03-06T10:00:00Z",
      });
    }
    if (url.pathname === `/v1/projects/${P1}`) {
      return json({ cursor: "c1", project: { id: P1, organisationId: ORG, name: "Alpha" } });
    }
    return json({ title: "Not found", status: 404 }, 404);
  });

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <TooltipProvider>{ui}</TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  return { host, unmount: () => act(async () => root.unmount()) };
};

describe("invite preview, signup, and acceptance", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
    globalThis.history.replaceState(null, "", "/");
  });

  it("preserves single-scope preview wording on signup", async () => {
    const view = await mountInvite(<InviteSignUp />, {
      organisationName: "xpdustry",
      roleName: "Viewer",
      scope: `project:${P1}`,
      scopeName: "xpdustry / Alpha",
      expiresAt: "2026-03-13T10:00:00Z",
    });
    await until(() => expect(view.host.textContent).toContain("xpdustry / Alpha"));
    expect(view.host.textContent).toContain("Join xpdustry as Viewer.");
    expect(view.host.textContent).toContain("Access to xpdustry / Alpha.");
    expect(view.host.querySelector('[aria-label="Invited scopes"]')).toBeNull();
    await view.unmount();
  });

  it("shows all affected scopes with readable names on signup preview", async () => {
    const view = await mountInvite(<InviteSignUp />, {
      organisationName: "xpdustry",
      roleName: "Operator",
      scope: `project:${P1}`,
      scopeName: "xpdustry / Alpha",
      additionalScopes: [`project:${P2}`, `unit:${U1}`],
      additionalScopeNames: ["xpdustry / Beta", null],
      expiresAt: "2026-03-13T10:00:00Z",
    });
    await until(() => expect(view.host.textContent).toContain("3 scopes"));
    const list = view.host.querySelector('[aria-label="Invited scopes"]');
    expect(list?.textContent).toContain("xpdustry / Alpha");
    expect(list?.textContent).toContain("xpdustry / Beta");
    expect(list?.textContent).toContain("a server");
    await view.unmount();
  });

  it("shows all affected scopes on AcceptInvite and preserves the acceptance flow", async () => {
    const accepted: Array<Record<string, unknown>> = [];
    const view = await mountInvite(
      <AcceptInvite />,
      {
        organisationName: "xpdustry",
        roleName: "Host",
        scope: `project:${P1}`,
        scopeName: "xpdustry / Alpha",
        additionalScopes: [`unit:${U1}`],
        additionalScopeNames: ["xpdustry / Beta / Lobby"],
        expiresAt: "2026-03-13T10:00:00Z",
      },
      (body) => accepted.push(body),
    );
    await until(() => expect(view.host.textContent).toContain("2 scopes"));
    const list = view.host.querySelector('[aria-label="Invited scopes"]');
    expect(list?.textContent).toContain("xpdustry / Alpha");
    expect(list?.textContent).toContain("xpdustry / Beta / Lobby");
    expect(view.host.textContent).toContain(
      "If you already have a role on any of these scopes, accepting replaces it.",
    );

    const acceptButton = [...view.host.querySelectorAll<HTMLButtonElement>("button")].find(
      (each) => each.textContent?.trim() === "Accept invite",
    );
    await act(async () => acceptButton?.click());
    await until(() => expect(accepted).toHaveLength(1));
    expect(accepted[0]).toEqual({ code: CODE });
    await view.unmount();
  });
});
