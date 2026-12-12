import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { IntegrationsTab } from "./IntegrationsTab.tsx";

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";

const integration = (id: string, address: string): Schemas["Integration"] => ({
  id,
  organisationId: ORG,
  name: address,
  kind: "cloudflare",
  address,
  accessKeyId: null,
  username: null,
  hasCredential: true,
  revision: 1,
  createdAt: "2026-11-23T00:00:00Z",
  updatedAt: "2026-11-23T00:00:00Z",
});

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const mount = async () => {
  vi.stubGlobal("fetch", async (request: Request) => {
    if (new URL(request.url).pathname === "/v1/checks") {
      const body: { readonly checks: ReadonlyArray<unknown> } = await request.json();
      return json({
        cursor: "c1",
        decisions: body.checks.map(() => ({
          status: "allow",
          reason: null,
          missing: [],
          extendUrl: null,
        })),
      });
    }
    return json({
      cursor: "c1",
      integrations: [
        integration("int_01m83gn9e8ef7bz15dxksj99sv", "xpdustry.com"),
        integration("int_01m83gn9e8ef7bz15dxksj99sw", "xpdustry.dev"),
      ],
    });
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <TooltipProvider>
          <IntegrationsTab org={ORG} />
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  const provider = (name: string) => host.querySelector(`button[aria-label="Add ${name}"]`);
  await act(async () => {
    await vi.waitFor(() =>
      expect(provider("Cloudflare DNS")?.getAttribute("aria-description")).toContain("connected"),
    );
  });
  return { host, provider, unmount: () => act(async () => root.unmount()) };
};

describe("IntegrationsTab", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("offers a direct action per provider and describes its state", async () => {
    const tab = await mount();
    expect(tab.provider("Cloudflare DNS")?.getAttribute("aria-description")).toBe(
      "2 zones connected",
    );
    for (const name of ["Git", "S3 storage", "Image registry"]) {
      expect(tab.provider(name)?.getAttribute("aria-description")).toBe("Not connected");
      expect(tab.provider(name)?.textContent).toBe(name);
    }
    await tab.unmount();
  });

  it("keeps planned providers inert", async () => {
    const tab = await mount();
    expect(tab.host.textContent).toContain("OIDC sign-in");
    expect(tab.provider("OIDC sign-in")).toBeNull();
    await tab.unmount();
  });

  it("still lists each connected integration", async () => {
    const tab = await mount();
    const items = [...tab.host.querySelectorAll("li")].map((each) => each.textContent ?? "");
    expect(items.some((each) => each.includes("xpdustry.com"))).toBe(true);
    expect(items.some((each) => each.includes("xpdustry.dev"))).toBe(true);
    await tab.unmount();
  });
});
