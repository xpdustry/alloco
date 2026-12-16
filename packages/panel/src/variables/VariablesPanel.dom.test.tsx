import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { createQueryClient } from "../api/queryClient.ts";
import { answerChecks } from "../test/dom.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { VariablesPanel } from "./VariablesPanel.tsx";

const variable = (key: string, value: string) => ({
  key,
  value,
  kind: "value",
  revision: 1,
  id: key,
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const mount = async (recipe?: string) => {
  const value = "https://example.test/" + "a".repeat(300);
  const sample = "sample value " + "x".repeat(240) + "\nend";
  const reveal = vi.fn(() => Response.json({ value: sample }));
  const writeText = vi.fn(async (_text: string) => undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/checks") {
      return answerChecks(request, () => true);
    }
    if (path === "/v1/projects/game/variables") {
      return Response.json({
        variables: [variable("WEB_URL", "overridden"), variable("WEB_PORT", "8080")],
      });
    }
    if (path === "/v1/units/hub/variables") {
      return Response.json({
        variables: [
          variable("WEB_URL", value),
          variable("REGION", "west"),
          { key: "SAMPLE", id: "sample", revision: 1, kind: "secret", value: null },
        ],
      });
    }
    if (path === "/v1/units/hub/variables/SAMPLE/reveal") return reveal();
    if (recipe !== undefined && path === "/v1/recipes/rcp_hub/revisions/rev_hub") {
      return Response.json({ revision: { yaml: recipe } });
    }
    throw new Error(path);
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <TooltipProvider>
          <VariablesPanel
            owner={{ kind: "unit", id: "hub" }}
            project="game"
            recipe={recipe === undefined ? undefined : { id: "rcp_hub", revision: "rev_hub" }}
          />
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  await act(async () => {
    await vi.waitFor(() => expect(host.textContent).toContain("WEB_PORT"));
  });
  return { host, root, value, writeText, reveal, sample };
};

it("keeps a standalone copy action while hidden and copies the revealed text without another read", async () => {
  const { host, root, writeText, reveal, sample } = await mount();
  const button = (label: string) =>
    host.querySelector<HTMLButtonElement>(`button[aria-label="${label} SAMPLE"]`);
  try {
    await act(async () => {
      await vi.waitFor(() => expect(button("Reveal")).not.toBeNull());
    });
    expect(button("Copy")?.textContent).toBe("");
    expect(reveal).not.toHaveBeenCalled();
    await act(async () => button("Reveal")?.click());
    const text = button("Copy")?.parentElement?.querySelector("code");
    expect(text?.textContent).toBe(sample);
    expect(text?.closest("button")).toBeNull();
    expect(button("Copy")?.getAttribute("aria-describedby")).toBe(text?.id);
    await act(async () => text?.click());
    expect(writeText).toHaveBeenCalledWith(sample);
    expect(reveal).toHaveBeenCalledTimes(1);
    await act(async () => button("Hide")?.click());
    expect(host.textContent).not.toContain("sample value");
    expect(button("Copy")?.textContent).toBe("");
  } finally {
    await act(async () => root.unmount());
  }
});

it("shows one source per name and copies the name independently from its value", async () => {
  const { host, root, writeText, reveal } = await mount();
  try {
    const name = (key: string) =>
      host.querySelector<HTMLButtonElement>(`button[aria-label="Copy ${key} name"]`);
    expect(host.querySelectorAll("tbody tr")).toHaveLength(4);
    expect(name("WEB_URL")?.closest("tr")?.textContent).toContain("Override");
    expect(name("WEB_PORT")?.closest("tr")?.textContent).toContain("Project");
    expect(name("REGION")?.closest("tr")?.textContent).toContain("Server");
    await act(async () => name("SAMPLE")?.click());
    expect(writeText).toHaveBeenCalledWith("SAMPLE");
    expect(reveal).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it("searches effective names only and copies a full value from the text", async () => {
  const { host, root, value, writeText, reveal } = await mount();
  try {
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Search variables"]');
    if (!input) throw new Error("Missing variable search");
    const search = (query: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          input,
          query,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
    });
    expect(document.activeElement).toBe(input);
    await search("  web_ ");
    expect(host.textContent).toContain("WEB_PORT");
    expect(host.textContent).toContain("WEB_URL");
    expect(host.textContent).not.toContain("overridden");
    expect(host.textContent).not.toContain("REGION");
    await act(async () =>
      host.querySelector<HTMLElement>('button[aria-label="Copy WEB_URL value"] span')?.click(),
    );
    expect(writeText).toHaveBeenCalledWith(value);
    await search("example.test");
    expect(host.textContent).toContain("No matching variables.");
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(input.value).toBe("");
    expect(host.textContent).toContain("REGION");
    expect(reveal).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it("marks the variables its recipe's fixed values hide, and warns as one is added, never showing a value", async () => {
  const { host, root } = await mount(
    "runtime:\n  env: { REGION: dummy-fixed, WEB_PORT: dummy-fixed, EXTRA: dummy-fixed }\n",
  );
  try {
    const row = (key: string) =>
      host.querySelector(`button[aria-label="Copy ${key} name"]`)?.closest("tr")?.textContent ?? "";
    await act(async () => {
      await vi.waitFor(() => expect(row("REGION")).toContain("Hidden by recipe"));
    });
    expect(row("WEB_PORT"), "an inherited one too").toContain("Hidden by recipe");
    expect(row("WEB_URL")).not.toContain("Hidden by recipe");
    expect(row("SAMPLE")).not.toContain("Hidden by recipe");

    const add = [...host.querySelectorAll("button")].find((each) =>
      each.textContent?.includes("Add variable"),
    );
    await act(async () => add?.click());
    const name = document.body.querySelector<HTMLInputElement>('input[placeholder="DATABASE_URL"]');
    if (!name) throw new Error("Missing the new variable's name");
    const type = (text: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(name, text);
        name.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await type("OTHER");
    expect(document.body.textContent).not.toContain("The recipe fixes");
    await type("EXTRA");
    expect(document.body.textContent).toContain("The recipe fixes EXTRA");
    expect(document.body.textContent).not.toContain("dummy-fixed");
  } finally {
    await act(async () => root.unmount());
  }
});

it("wraps a long value to three lines, opens the rest and still copies all of it", async () => {
  // Happy DOM lays nothing out: a value's text is as tall as its length makes it.
  const scrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.dataset["slot"] === "copy-text" && (this.textContent ?? "").length > 100
        ? 200
        : 16;
    },
  });
  const { host, root, value, writeText } = await mount();
  try {
    const more = (key: string) =>
      host.querySelector<HTMLButtonElement>(`button[aria-label$=" of ${key}"]`);
    const text = (key: string) =>
      host.querySelector<HTMLElement>(
        `button[aria-label="Copy ${key} value"] [data-slot=copy-text]`,
      );
    expect(more("REGION")).toBeNull();
    expect(more("SAMPLE")).toBeNull();
    expect(text("REGION")?.classList.contains("line-clamp-3")).toBe(true);
    expect(more("WEB_URL")?.textContent).toBe("Show more");
    expect(more("WEB_URL")?.getAttribute("aria-expanded")).toBe("false");
    expect(text("WEB_URL")?.classList.contains("line-clamp-3")).toBe(true);
    await act(async () => more("WEB_URL")?.click());
    expect(more("WEB_URL")?.textContent).toBe("Show less");
    expect(more("WEB_URL")?.getAttribute("aria-label")).toBe("Show less of WEB_URL");
    expect(more("WEB_URL")?.getAttribute("aria-expanded")).toBe("true");
    expect(text("WEB_URL")?.classList.contains("line-clamp-3")).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
    await act(async () => text("WEB_URL")?.click());
    expect(writeText).toHaveBeenCalledWith(value);
    await act(async () => more("WEB_URL")?.click());
    expect(text("WEB_URL")?.classList.contains("line-clamp-3")).toBe(true);
  } finally {
    await act(async () => root.unmount());
    if (scrollHeight !== undefined)
      Object.defineProperty(HTMLElement.prototype, "scrollHeight", scrollHeight);
  }
});
