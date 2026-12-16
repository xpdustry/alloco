import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { integrationsQuery } from "../api/orgAdmin.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { answerChecks, json, press, typed, until } from "../test/dom.ts";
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

const mount = async () => {
  vi.stubGlobal("fetch", async (request: Request) => {
    if (new URL(request.url).pathname === "/v1/checks") {
      return answerChecks(request, () => true);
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
  const client = createQueryClient({ retryDelay: 0 });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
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
  return { host, client, provider, unmount: () => act(async () => root.unmount()) };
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
    expect(tab.host.textContent).not.toContain("Planned");
    await tab.unmount();
  });

  it("still lists each connected integration", async () => {
    const tab = await mount();
    const items = [...tab.host.querySelectorAll("li")].map((each) => each.textContent ?? "");
    expect(items.some((each) => each.includes("xpdustry.com"))).toBe(true);
    expect(items.some((each) => each.includes("xpdustry.dev"))).toBe(true);
    await tab.unmount();
  });

  it("tells an open edit when the integration changed elsewhere", async () => {
    // B27: the dialog follows the live list, so it sees a change the stream brought in.
    const tab = await mount();
    await press(tab.host.querySelector('button[aria-label="Actions for xpdustry.com"]'));
    await until(() =>
      expect(
        [...document.body.querySelectorAll("[role=menuitem]")].find(
          (each) => each.textContent === "Edit",
        ),
      ).toBeDefined(),
    );
    await press(
      [...document.body.querySelectorAll("[role=menuitem]")].find(
        (each) => each.textContent === "Edit",
      ),
    );
    const dialog = () => document.body.querySelector("[role=dialog]");
    await until(() => expect(dialog()?.textContent).toContain("Edit xpdustry.com"));
    const name = dialog()?.querySelector<HTMLInputElement>("input");
    if (name === null || name === undefined) throw new Error("the dialog has no field");
    await typed(name, "main zone");
    const moved = "This changed while you were editing.";
    expect(dialog()?.textContent).not.toContain(moved);

    await act(async () =>
      tab.client.setQueryData(integrationsQuery(ORG).queryKey, {
        cursor: "c2",
        integrations: [
          {
            ...integration("int_01m83gn9e8ef7bz15dxksj99sv", "xpdustry.com"),
            name: "renamed elsewhere",
            revision: 2,
          },
          integration("int_01m83gn9e8ef7bz15dxksj99sw", "xpdustry.dev"),
        ],
      }),
    );
    await until(() => expect(dialog()?.textContent).toContain(moved));
    await tab.unmount();
  });
});
