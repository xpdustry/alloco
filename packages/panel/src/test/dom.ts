import { act } from "react";
import { vi } from "vitest";

import type { Schemas } from "../api/client.ts";

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The node returns a decision for each check in the order it received them. */
export const answerChecks = async (
  request: Request,
  allow: (check: Schemas["Check"]) => boolean,
  reason: string | null = "Not allowed.",
) => {
  const { checks }: { readonly checks: ReadonlyArray<Schemas["Check"]> } = await request.json();
  const decisions = checks.map((check): Schemas["CapabilityDecision"] =>
    allow(check)
      ? { status: "allow", reason: null, missing: [], extendUrl: null }
      : { status: "deny", reason, missing: [], extendUrl: null },
  );
  return json({ cursor: "c1", decisions });
};

export const until = (seen: () => void, timeout?: number) =>
  act(async () => {
    await vi.waitFor(seen, timeout);
  });

export const press = (target: Element | null | undefined) =>
  act(async () => {
    if (!target) throw new Error("nothing to press");
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });

export const typed = (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

export const setMobile = (mobile: boolean) => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: mobile && query.includes("767px"),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
};
