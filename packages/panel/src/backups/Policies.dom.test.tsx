import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { BackupPolicies } from "./Policies.tsx";

declare global {
  // React reads this global to know it runs under a test.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";

const NIGHTLY: Schemas["BackupPolicy"] = {
  id: "bpl_01m83gn9e8ef7bz15dxksj99sv",
  organisationId: ORG,
  name: "nightly",
  tiers: { daily: 7 },
  destination: { kind: "local" },
  revision: 1,
  createdAt: "2026-12-07T12:00:00.000Z",
};

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const decision = (allowed: boolean): Schemas["CapabilityDecision"] =>
  allowed
    ? { status: "allow", reason: null, missing: [], extendUrl: null }
    : { status: "deny", reason: "Requires Configuration full.", missing: [], extendUrl: null };

/** Waits for `seen` to hold, letting React apply what the node answers meanwhile. */
const until = (seen: () => void) =>
  act(async () => {
    await vi.waitFor(seen);
  });

/** A node with one policy, allowing exactly the `allowed` actions on the organisation. */
const mount = async (allowed: ReadonlyArray<string>) => {
  const asked: Array<Schemas["Check"]> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/checks") {
      const body: { readonly checks: ReadonlyArray<Schemas["Check"]> } = await request.json();
      asked.push(...body.checks);
      return json({
        cursor: "c1",
        decisions: body.checks.map((check) => decision(allowed.includes(check.action))),
      });
    }
    return json({ cursor: "c1", policies: [NIGHTLY] });
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <BackupPolicies org={ORG} />
      </QueryClientProvider>,
    );
  });
  await until(() => expect(host.textContent).toContain("nightly"));
  const row = host.querySelector<HTMLButtonElement>("button[aria-expanded]");
  await act(async () => row?.click());
  const button = (name: string) =>
    [...host.querySelectorAll("button")].find((each) => each.textContent?.trim() === name);
  return {
    asked,
    button,
    name: () => host.querySelector<HTMLInputElement>('input[type="text"], input:not([type])'),
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
};

describe("BackupPolicies", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks the node about each thing it offers, by the action that does it", async () => {
    const page = await mount(["org.update", "backupPolicy.update", "backupPolicy.delete"]);
    await until(() => expect(page.name()?.disabled).toBe(false));
    expect(page.asked.map((check) => [check.action, check.targets])).toEqual(
      expect.arrayContaining([
        ["org.update", { org: ORG }],
        ["backupPolicy.update", { org: ORG }],
        ["backupPolicy.delete", { org: ORG }],
      ]),
    );
    expect(page.button("New policy")?.disabled).toBe(false);
    expect(page.button("Delete")).toBeDefined();
    await page.unmount();
  });

  it("opens a policy read-only for whoever may create one but not change it", async () => {
    const page = await mount(["org.update"]);
    await until(() => expect(page.button("New policy")?.disabled).toBe(false));
    expect(page.name()?.disabled).toBe(true);
    expect(page.button("Save")).toBeUndefined();
    expect(page.button("Delete")).toBeUndefined();
    await page.unmount();
  });

  it("offers no delete to whoever may only change a policy", async () => {
    const page = await mount(["backupPolicy.update"]);
    await until(() => expect(page.name()?.disabled).toBe(false));
    expect(page.button("Save")).toBeDefined();
    expect(page.button("Delete")).toBeUndefined();
    await page.unmount();
  });
});
