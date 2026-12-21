import { notifyManager } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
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

/** Lets React draw what the queries answered so far: TanStack hands answers over on this queue. */
export const delivered = () =>
  act(async () => new Promise<void>((resolve) => notifyManager.schedule(resolve)));

const roots = new Set<Root>();

/** A React root on `host`, for `unmountRoots` to take down. */
export const rooted = (host: Element) => {
  const root = createRoot(host);
  roots.add(root);
  return root;
};

/** Takes down every root `rooted` made: in afterEach, before the page is emptied under them. */
export const unmountRoots = () =>
  act(async () => {
    for (const root of roots) root.unmount();
    roots.clear();
  });

export const until = (seen: () => void, timeout?: number) =>
  act(async () => {
    await vi.waitFor(seen, timeout);
  });

export const press = (target: Element | null | undefined) =>
  act(async () => {
    if (!target) throw new Error("nothing to press");
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });

export const typed = (input: HTMLInputElement | HTMLTextAreaElement, value: string) =>
  act(async () => {
    const kind = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(kind.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

/** Wears the phone's shell or the desktop's, as public/boot.js would pick it. */
export const setMobile = (mobile: boolean) => {
  document.documentElement.dataset["shell"] = mobile ? "phone" : "desktop";
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
};
