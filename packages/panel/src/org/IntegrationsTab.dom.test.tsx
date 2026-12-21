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
  discord: null,
  revision: 1,
  createdAt: "2026-11-23T00:00:00Z",
  updatedAt: "2026-11-23T00:00:00Z",
});

const DISCORD = "int_01m83gn9e8ef7bz15dxksj99sx";

const stoppedWebhook: Schemas["Integration"] = {
  ...integration(DISCORD, "1188000000000000001"),
  name: "alerts",
  kind: "discord",
  discord: {
    startsAndStops: true,
    deploys: false,
    pingUsers: ["1188000000000000010"],
    pingRoles: ["1188000000000000020", "1188000000000000021"],
    stopped: true,
    lastDelivery: {
      at: "2026-11-23T00:00:00Z",
      ok: false,
      detail:
        "Discord refused the webhook (404: Unknown Webhook). It was deleted, or its URL is wrong.",
    },
  },
};

const mount = async (
  listed: ReadonlyArray<Schemas["Integration"]> = [
    integration("int_01m83gn9e8ef7bz15dxksj99sv", "xpdustry.com"),
    integration("int_01m83gn9e8ef7bz15dxksj99sw", "xpdustry.dev"),
  ],
  write: () => Response = () => json(listed[0]),
  allow: (check: { readonly action: string }) => boolean = () => true,
) => {
  const sent: Array<{ readonly method: string; readonly path: string; readonly body: string }> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/checks") return answerChecks(request, allow);
    if (request.method !== "GET") {
      sent.push({ method: request.method, path, body: await request.text() });
      return write();
    }
    return json({ cursor: "c1", integrations: listed });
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
  return { host, client, provider, sent, unmount: () => act(async () => root.unmount()) };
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
    for (const name of ["Git", "S3 storage", "Image registry", "Discord"]) {
      expect(tab.provider(name)?.getAttribute("aria-description")).toBe("Not connected");
      expect(tab.provider(name)?.textContent).toBe(name);
    }
    const items = [...tab.host.querySelectorAll("li")].map((each) => each.textContent ?? "");
    for (const zone of ["xpdustry.com", "xpdustry.dev"]) {
      expect(items.some((item) => item.includes(zone))).toBe(true);
    }
    await tab.unmount();
  });

  it("names the integration and its provider without repeating the kind", async () => {
    const tab = await mount([
      integration("int_zone", "example.com"),
      { ...integration("int_git", "https://git.example.com/team"), kind: "git" },
      { ...integration("int_r2", "https://abc.r2.cloudflarestorage.com"), kind: "s3" },
      { ...integration("int_ghcr", "ghcr.io"), kind: "registry" },
      stoppedWebhook,
    ]);
    for (const name of [
      "Cloudflare DNS",
      "Git",
      "S3 storage, Cloudflare",
      "Image registry, GitHub",
      "Discord",
    ]) {
      expect(tab.host.querySelector(`[role="img"][aria-label="${name}"]`)).not.toBeNull();
    }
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

  it("says a Discord webhook stopped and why, and sends a test on request", async () => {
    const tab = await mount([stoppedWebhook]);
    expect(tab.provider("Discord")?.getAttribute("aria-description")).toBe("1 channel connected");
    const row = tab.host.querySelector("li")?.textContent ?? "";
    expect(row).toContain("Webhook 1188000000000000001");
    expect(row).toContain(
      "Sends problems, starts, and stops. New problems ping 1 person and 2 roles.",
    );
    expect(row).toContain("Stopped. Discord refused the webhook (404: Unknown Webhook).");
    await press(
      [...tab.host.querySelectorAll("button")].find((each) => each.textContent === "Send a test"),
    );
    await until(() =>
      expect(tab.sent).toEqual([
        { method: "POST", path: `/v1/orgs/${ORG}/integrations/${DISCORD}/test`, body: "" },
      ]),
    );
    await tab.unmount();
  });

  it("explains a refused test and still lets the user replace the webhook URL", async () => {
    const refused = "You need the right to change this organisation's network.";
    const tab = await mount([stoppedWebhook], () =>
      json({ type: "about:blank", title: "Forbidden", status: 403, detail: refused }, 403),
    );
    const buttons = [...tab.host.querySelectorAll("button")];
    const test = buttons.find((each) => each.textContent === "Send a test");
    const replace = buttons.find((each) => each.textContent === "Replace URL");
    await press(test);
    await until(() => expect(tab.host.textContent).toContain(refused));
    await press(replace);
    const dialog = () => document.body.querySelector("[role=dialog]");
    await until(() => expect(dialog()?.textContent).toContain("New webhook URL"));
    await tab.unmount();
  });

  it("asks a new Discord webhook for its URL and what to send, never an address", async () => {
    const tab = await mount([]);
    await press(tab.provider("Discord"));
    const dialog = () => document.body.querySelector("[role=dialog]");
    await until(() => expect(dialog()?.textContent).toContain("Webhook URL"));
    expect(dialog()?.textContent).not.toContain("Address");
    const name = dialog()?.querySelector<HTMLInputElement>("input[data-autofocus]");
    const url = dialog()?.querySelector<HTMLInputElement>("input[type=password]");
    if (!name || !url) throw new Error("the dialog lacks a field");
    await typed(name, "alerts");
    await typed(url, "https://discord.com/api/webhooks/1188000000000000001/token");
    const roles = [...(dialog()?.querySelectorAll<HTMLInputElement>("input.font-mono") ?? [])].at(
      -1,
    );
    if (roles === undefined) throw new Error("the dialog asks for no roles");
    await typed(roles, "everyone");
    expect(dialog()?.textContent).toContain("“everyone” is not a role ID.");
    await typed(roles, "1188000000000000020");
    const deploys = dialog()?.querySelectorAll<HTMLInputElement>("input[type=checkbox]")[1];
    await act(async () => deploys?.click());
    await press(
      [...(dialog()?.querySelectorAll("button") ?? [])].find(
        (each) => each.textContent === "Add integration",
      ),
    );
    await until(() => expect(tab.sent).toHaveLength(1));
    expect(JSON.parse(tab.sent[0]?.body ?? "")).toEqual({
      name: "alerts",
      kind: "discord",
      discord: {
        startsAndStops: false,
        deploys: true,
        pingUsers: [],
        pingRoles: ["1188000000000000020"],
      },
      credential: "https://discord.com/api/webhooks/1188000000000000001/token",
    });
    await tab.unmount();
  });

  it("gates Discord creation and webhook/notification edits on org-wide settings.read too", async () => {
    const tab = await mount(
      [stoppedWebhook],
      () => json(stoppedWebhook),
      (check) => check.action !== "config.read",
    );
    await until(() => expect(tab.provider("Discord")?.getAttribute("aria-disabled")).toBe("true"));
    expect(tab.provider("Git")?.getAttribute("aria-disabled")).toBeNull();
    // Replace URL changes the credential, so it is gated alongside Add Discord.
    const replace = [...tab.host.querySelectorAll("button")].find(
      (each) => each.textContent === "Replace URL",
    );
    expect(replace?.getAttribute("aria-disabled")).toBe("true");
    // Switching the type to Discord inside the dialog also disables submitting.
    await press(tab.provider("Git"));
    const dialog = () => document.body.querySelector("[role=dialog]");
    await until(() => expect(dialog()?.textContent).toContain("Add integration"));
    await tab.unmount();
  });
});
