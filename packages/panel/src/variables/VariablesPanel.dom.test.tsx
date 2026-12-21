import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { answerChecks, press, typed, until } from "../test/dom.ts";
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

const mount = async (
  recipe?: string,
  builtins?: unknown,
  allow: (check: Schemas["Check"]) => boolean = () => true,
) => {
  const saved: Array<unknown> = [];
  const value = "https://example.test/" + "a".repeat(300);
  const sample = "sample value " + "x".repeat(240) + "\nend";
  const reveal = vi.fn(() => Response.json({ value: sample }));
  const writeText = vi.fn(async (_text: string) => undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/checks") {
      return answerChecks(request, allow);
    }
    if (path === "/v1/projects/game/variables") {
      return Response.json({
        variables: [variable("WEB_URL", "overridden"), variable("WEB_PORT", "8080")],
      });
    }
    if (path === "/v1/units/hub/variables" && request.method !== "GET") {
      saved.push(await request.json());
      return Response.json({ variables: [] });
    }
    if (path === "/v1/units/hub/variables") {
      return Response.json({
        builtins,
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
  return { host, root, value, writeText, reveal, sample, saved };
};

it("keeps a standalone copy action while hidden and copies the revealed text without another read", async () => {
  const { host, root, writeText, reveal, sample } = await mount();
  const button = (label: string) =>
    host.querySelector<HTMLButtonElement>(`button[aria-label="${label} SAMPLE"]`);
  try {
    await act(async () => {
      await vi.waitFor(() => expect(button("Reveal")).not.toBeNull());
    });
    expect(button("Copy")?.textContent).toBe("Secret");
    expect(reveal).not.toHaveBeenCalled();
    await act(async () => button("Reveal")?.click());
    const text = button("Copy")?.querySelector<HTMLElement>("[data-slot=copy-text]");
    expect(text?.textContent).toBe(sample);
    expect(text?.closest("button")).toBe(button("Copy"));
    expect(button("Copy")?.getAttribute("aria-describedby")).toBe(text?.id);
    await act(async () => text?.click());
    expect(writeText).toHaveBeenCalledWith(sample);
    expect(reveal).toHaveBeenCalledTimes(1);
    await act(async () => button("Hide")?.click());
    expect(host.textContent).not.toContain("sample value");
    expect(button("Copy")?.textContent).toBe("Secret");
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

it("unfolds a cut value from its chevron and copies it from its text in either state", async () => {
  const width = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return (this.textContent ?? "").length > 100 ? 300 : 0;
  });
  const { host, root, value, writeText } = await mount();
  try {
    const button = (label: string) =>
      host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    expect(button("Expand REGION value")).toBeNull();
    expect(button("Copy REGION value")?.textContent).toBeTruthy();
    const toggle = button("Expand WEB_URL value");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle?.click());
    expect(button("Collapse WEB_URL value")).toBe(toggle);
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(writeText).not.toHaveBeenCalled();
    await act(async () => button("Copy WEB_URL value")?.click());
    expect(writeText).toHaveBeenCalledWith(value);
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    await act(async () => toggle?.click());
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => button("Copy WEB_URL value")?.click());
    expect(writeText).toHaveBeenCalledTimes(2);
  } finally {
    width.mockRestore();
    await act(async () => root.unmount());
  }
});

it("copies built-in names and values without revealing overrides or offering missing values", async () => {
  const { host, root, writeText, reveal } = await mount(undefined, [
    { key: "ALLOCO_ORG", value: "Games", overridden: false, fixed: false },
    { key: "ALLOCO_PROJECT", value: "original-project", overridden: true, fixed: false },
    {
      key: "ALLOCO_DOMAIN",
      value: null,
      unavailable: "No domain yet.",
      overridden: false,
      fixed: false,
    },
    { key: "ALLOCO_SERVER", value: "server", overridden: false, fixed: true },
  ]);
  const button = (what: string) =>
    host.querySelector<HTMLButtonElement>(`button[aria-label="Copy ${what}"]`);
  try {
    expect(host.textContent).toContain("No domain yet.");
    expect(host.textContent).toContain("Overridden by a variable");
    expect(host.textContent).toContain("Recipe sets the environment value");
    expect(host.textContent).not.toContain("original-project");
    expect(button("ALLOCO_DOMAIN value")).toBeNull();
    await act(async () => button("ALLOCO_ORG name")?.click());
    expect(writeText).toHaveBeenLastCalledWith("ALLOCO_ORG");
    await act(async () => button("ALLOCO_ORG value")?.click());
    expect(writeText).toHaveBeenLastCalledWith("Games");
    expect(reveal).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

const button = (name: string) =>
  [...document.body.querySelectorAll<HTMLElement>("button")].find(
    (each) => each.textContent?.trim() === name || each.getAttribute("aria-label") === name,
  );
const dialog = () => document.body.querySelector<HTMLElement>("[role=dialog]");
const off = (each: Element | null | undefined) =>
  each?.getAttribute("aria-disabled") === "true" || each?.hasAttribute("disabled") === true;

/** What a variable's menu offers, and whether each is off. */
const menuOf = async (key: string) => {
  await press(button(`Actions for ${key}`));
  const items = () => [...document.body.querySelectorAll<HTMLElement>("[role=menuitem]")];
  await until(() => expect(items().length).toBeGreaterThan(0));
  const found = items().map((each) => [each.textContent, off(each)] as const);
  await act(async () =>
    items()[0]?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  await until(() => expect(items()).toHaveLength(0));
  return found;
};

/** "Add variable", opened, filled in and with its Secret box at hand. */
const adding = async (value: string) => {
  await until(() => expect(off(button("Add variable"))).toBe(false));
  await press(button("Add variable"));
  await until(() => expect(dialog()).not.toBeNull());
  const secret = () => dialog()?.querySelector("[role=checkbox]");
  const name = dialog()?.querySelector("input");
  if (!name) throw new Error("no name field");
  await typed(name, "FRESH");
  const field = dialog()?.querySelector<HTMLInputElement | HTMLTextAreaElement>(
    'textarea, input[type="password"]',
  );
  if (!field) throw new Error("no value field");
  await typed(field, value);
  return { secret, submit: () => dialog()?.querySelector("button[type=submit]") };
};

it("edits plain variables with the right to settings alone, and leaves secrets be", async () => {
  const { root, saved } = await mount(
    undefined,
    undefined,
    (check) => check.action === "config.write" || check.action === "config.read",
  );
  try {
    await until(() => expect(button("Actions for REGION")).toBeDefined());
    expect((await menuOf("REGION")).map(([, disabled]) => disabled)).toEqual([false, false]);
    expect((await menuOf("SAMPLE")).map(([, disabled]) => disabled)).toEqual([true, true]);
    const { secret, submit } = await adding("plain");
    expect(secret()?.getAttribute("aria-checked")).toBe("false");
    expect(off(secret())).toBe(true);
    expect(dialog()?.textContent).toContain(
      "A secret variable takes “Reveal and edit stored secrets”, which you don't have here.",
    );
    expect(off(submit())).toBe(false);
    await press(submit());
    await until(() => expect(saved).toHaveLength(1));
    expect(JSON.stringify(saved[0])).toContain('"kind":"value"');
  } finally {
    await act(async () => root.unmount());
  }
});

it("manages secrets with the right to them alone, and leaves plain variables be", async () => {
  const { root, saved } = await mount(
    undefined,
    undefined,
    (check) => check.action === "secret.write" || check.action === "secret.reveal",
  );
  try {
    await until(() => expect(button("Actions for SAMPLE")).toBeDefined());
    expect((await menuOf("SAMPLE")).map(([, disabled]) => disabled)).toEqual([false, false]);
    expect((await menuOf("REGION")).map(([, disabled]) => disabled)).toEqual([true, true]);
    // Overriding a project variable creates one of the server's own, in the kind the caller holds.
    expect((await menuOf("WEB_PORT")).map(([, disabled]) => disabled)).toEqual([false]);
    const { secret, submit } = await adding("hush");
    expect(secret()?.getAttribute("aria-checked")).toBe("true");
    expect(off(secret())).toBe(true);
    await press(submit());
    await until(() => expect(saved).toHaveLength(1));
    expect(JSON.stringify(saved[0])).toContain('"kind":"secret"');
  } finally {
    await act(async () => root.unmount());
  }
});

it("chooses either kind with both rights, and offers nothing with neither", async () => {
  const both = await mount();
  try {
    await until(() => expect(button("Actions for REGION")).toBeDefined());
    for (const key of ["REGION", "SAMPLE"]) {
      expect((await menuOf(key)).map(([, disabled]) => disabled)).toEqual([false, false]);
    }
    const { secret } = await adding("either");
    expect(off(secret())).toBe(false);
    await act(async () =>
      dialog()?.querySelector<HTMLInputElement>("input[type=checkbox]")?.click(),
    );
    await until(() => expect(secret()?.getAttribute("aria-checked")).toBe("true"));
  } finally {
    await act(async () => both.root.unmount());
  }
  document.body.replaceChildren();
  const neither = await mount(undefined, undefined, () => false);
  try {
    await until(() => expect(button("Add variable")?.getAttribute("aria-disabled")).toBe("true"));
    expect(button("Actions for REGION")).toBeUndefined();
  } finally {
    await act(async () => neither.root.unmount());
  }
});
