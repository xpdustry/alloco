import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { MintTokenDialog } from "./TokenDialog.tsx";

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5a";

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

interface Check {
  readonly targets: {
    readonly grants?: ReadonlyArray<{ readonly category: string; readonly level: string }>;
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const until = (seen: () => void) =>
  act(async () => {
    await vi.waitFor(seen);
  });

const typed = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

/** The person holds Write at most in one organisation, and nothing on the node. */
const open = async () => {
  const minted: Array<unknown> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/orgs") {
      return json({ cursor: "c1", organisations: [{ id: ORG, name: "xpdustry" }] });
    }
    if (path === `/v1/orgs/${ORG}/projects`) return json({ cursor: "c1", projects: [] });
    if (path === `/v1/orgs/${ORG}/roles`) return json({ cursor: "c1", roles: [] });
    if (path === "/v1/me/tokens" && request.method === "POST") {
      minted.push(await request.json());
      return json({ token: {}, secret: "alloco_secret" });
    }
    if (path === "/v1/checks") {
      const body: { readonly checks: ReadonlyArray<Check> } = await request.json();
      return json({
        cursor: "c1",
        decisions: body.checks.map((check) =>
          check.targets.grants?.some(
            (grant) => grant.level === "full" || grant.category === "node",
          ) === true
            ? { status: "deny", reason: "Above your access.", missing: [], extendUrl: null }
            : { status: "allow", reason: null, missing: [], extendUrl: null },
        ),
      });
    }
    return json({}, 404);
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <MeContext value={ME}>
          <MintTokenDialog org={ORG} onClose={() => undefined} />
        </MeContext>
      </QueryClientProvider>,
    ),
  );
  const button = (name: string) =>
    [...document.body.querySelectorAll("button")].find((each) => each.textContent?.trim() === name);
  const preset = (name: string) =>
    [...document.body.querySelectorAll<HTMLButtonElement>('[aria-label="Preset"] button')].find(
      (each) => each.textContent?.trim() === name,
    );
  const cell = (category: string, level: string) =>
    document.body.querySelector<HTMLButtonElement>(
      `[role=radiogroup][aria-label="${category}"] [role=radio][aria-label="${level}"]`,
    );
  return { root, minted, button, preset, cell };
};

describe("New token", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("locks the Node row outside the node and every level above the owner's own", async () => {
    const dialog = await open();
    await until(() =>
      expect(dialog.cell("Config", "Read")?.getAttribute("aria-checked")).toBe("true"),
    );
    expect(dialog.preset("Read-only")?.getAttribute("aria-pressed")).toBe("true");
    expect(document.body.textContent).toContain("Node scope only");
    expect(dialog.cell("Node", "Read")?.disabled).toBe(true);
    expect(dialog.cell("Node", "Full")?.disabled).toBe(true);
    await until(() => expect(dialog.cell("Data", "Full")?.disabled).toBe(true));
    expect(dialog.cell("Data", "Write")?.disabled).toBe(false);
    expect(document.body.textContent).toContain("Bounded by your own access.");
    await act(async () => dialog.root.unmount());
  });

  it("offers presets within the owner's rights, and any change makes it custom", async () => {
    const dialog = await open();
    await until(() => expect(dialog.preset("Org developer")?.disabled).toBe(false));
    expect(dialog.preset("Node operator")?.disabled).toBe(true);
    await act(async () => dialog.preset("Org developer")?.click());
    expect(dialog.cell("Config", "Write")?.getAttribute("aria-checked")).toBe("true");
    expect(dialog.cell("Access", "Read")?.getAttribute("aria-checked")).toBe("true");
    await until(() => expect(dialog.cell("Data", "Read")?.disabled).toBe(false));
    await act(async () => dialog.cell("Data", "Read")?.click());
    expect(dialog.preset("Custom")?.getAttribute("aria-pressed")).toBe("true");

    const name = document.body.querySelector<HTMLInputElement>("input:not([type=date])");
    if (name === null) throw new Error("the dialog has no name field");
    await act(async () => typed(name, "claude-sandbox"));
    await until(() => expect(dialog.button("Create token")?.disabled).toBe(false));
    await act(async () => dialog.button("Create token")?.click());
    await until(() => expect(dialog.minted).toHaveLength(1));
    expect(dialog.minted[0]).toMatchObject({
      name: "claude-sandbox",
      grants: [
        { scope: `org:${ORG}`, category: "access", level: "read" },
        { scope: `org:${ORG}`, category: "config", level: "write" },
        { scope: `org:${ORG}`, category: "power", level: "write" },
        { scope: `org:${ORG}`, category: "data", level: "read" },
        { scope: `org:${ORG}`, category: "console", level: "write" },
        { scope: `org:${ORG}`, category: "network", level: "write" },
      ],
    });
    await act(async () => dialog.root.unmount());
  });
});
