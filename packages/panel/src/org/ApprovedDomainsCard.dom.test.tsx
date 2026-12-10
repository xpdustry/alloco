import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { ApprovedDomainsCard } from "./ApprovedDomainsCard.tsx";

declare global {
  // React reads this global to know it runs under a test.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";

const STALE = {
  type: "https://alloco.dev/problems/conflict",
  title: "Conflict",
  status: 409,
  code: "stale_revision",
  detail: "The approved domains changed since revision 1.",
};

const json = (status: number, body: unknown, type = "application/json") =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": type } });

const allow: Schemas["CapabilityDecision"] = {
  status: "allow",
  reason: null,
  missing: [],
  extendUrl: null,
};

/**
 * A node keeping `approved` at revision 1, refusing a `PUT` naming any other revision as stale;
 * `refuse` makes it refuse the next `PUT` as stale regardless, as if another admin got there first.
 */
const node = (approved: ReadonlyArray<string>) => {
  let current: Schemas["OrgDomainVerification"] = {
    organisationId: ORG,
    approvedDomains: [...approved],
    zoneRecordValue: "alloco-verify=x",
    zones: [],
    revision: 1,
    updatedAt: null,
  };
  const sent: Array<Schemas["OrgDomainVerificationUpdate"]> = [];
  const state = { refuse: false, sent };
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/checks") {
      const body: { readonly checks: ReadonlyArray<Schemas["Check"]> } = await request.json();
      return json(200, { cursor: "c1", decisions: body.checks.map(() => allow) });
    }
    if (request.method === "GET") return json(200, current);
    const body: Schemas["OrgDomainVerificationUpdate"] = await request.json();
    state.sent.push(body);
    if (state.refuse || body.revision !== current.revision) {
      state.refuse = false;
      return json(409, STALE, "application/problem+json");
    }
    current = {
      ...current,
      approvedDomains: [...body.approvedDomains].sort(),
      revision: current.revision + 1,
    };
    return json(200, current);
  });
  return state;
};

const until = (seen: () => void) =>
  act(async () => {
    await vi.waitFor(seen);
  });

const typed = (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

const mount = async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <ApprovedDomainsCard org={ORG} />
      </QueryClientProvider>,
    );
  });
  const button = (name: string) =>
    [...document.body.querySelectorAll("button")].find(
      (each) => each.textContent?.trim() === name || each.getAttribute("aria-label") === name,
    );
  const click = (name: string) =>
    act(async () => {
      button(name)?.click();
    });
  const dialog = (name: string) =>
    [...document.body.querySelectorAll('[role="alertdialog"] button')].find(
      (each) => each.textContent?.trim() === name,
    );
  const confirm = (name: string) =>
    act(async () => {
      if (!(dialog(name) instanceof HTMLButtonElement)) throw new Error(`no ${name} in a dialog`);
      dialog(name)?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  const entries = () =>
    [...host.querySelectorAll('ul[aria-label="Approved domains"] li > span:first-child')].map(
      (each) => each.textContent,
    );
  return {
    host,
    button,
    click,
    dialog,
    confirm,
    entries,
    input: () => host.querySelector<HTMLInputElement>('input[placeholder="*.example.org"]'),
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
};

describe("ApprovedDomainsCard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("adds then removes without a reload, each save based on the one before", async () => {
    const sent = node(["example.org"]).sent;
    const card = await mount();
    await until(() => expect(card.entries()).toEqual(["example.org"]));
    const input = card.input();
    if (input === null) throw new Error("no form to approve a domain");
    await typed(input, "*.example.org");
    await until(() => expect(card.button("Approve")?.disabled).toBe(false));
    await card.click("Approve");
    await until(() => expect(card.entries()).toEqual(["*.example.org", "example.org"]));
    await card.click("Remove example.org");
    await until(() => expect(card.dialog("Remove")).toBeDefined());
    await card.confirm("Remove");
    await until(() => expect(card.entries()).toEqual(["*.example.org"]));
    expect(sent.map((each) => each.revision)).toEqual([1, 2]);
    expect(document.body.textContent).not.toContain("changed since");
    await card.unmount();
  });

  it("forgets a refused removal once its dialog closes", async () => {
    const state = node(["a.example.org", "b.example.org"]);
    const card = await mount();
    await until(() => expect(card.entries()).toHaveLength(2));
    state.refuse = true;
    await card.click("Remove a.example.org");
    await until(() => expect(card.dialog("Remove")).toBeDefined());
    await card.confirm("Remove");
    await until(() => expect(document.body.textContent).toContain("changed since"));
    await card.confirm("Cancel");
    await until(() => expect(card.dialog("Cancel")).toBeUndefined());
    await card.click("Remove b.example.org");
    await until(() => expect(card.dialog("Remove")).toBeDefined());
    expect(document.body.textContent).not.toContain("changed since");
    await card.unmount();
  });
});
