import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { STATUS_HIGHLIGHT } from "../ui/StatusDot.tsx";
import { Playground } from "./Playground.tsx";

const mount = async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <TooltipProvider>
        <Playground />
      </TooltipProvider>,
    ),
  );
  const choose = async (label: string) => {
    const button = [...host.querySelectorAll("button")].find(
      (el) => el.textContent?.startsWith(label) || el.getAttribute("aria-label") === label,
    );
    if (!button) throw new Error(`Missing button ${label}`);
    await act(async () => {
      button.focus();
      button.click();
    });
  };
  return { host, choose, unmount: () => act(async () => root.unmount()) };
};

describe("Design playground", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
    document.documentElement.removeAttribute("data-imprime");
  });
  it("uses the document palette and restores the shipped theme without an opt-in", async () => {
    document.documentElement.dataset["imprime"] = "braise";
    const page = await mount();
    try {
      const current = () => page.host.querySelector("[data-pressed]")?.textContent;
      expect(current()).toBe("Braise");
      await page.choose("Warm Obsidian");
      expect(current()).toBe("Warm Obsidian");
      expect(document.documentElement.hasAttribute("data-imprime")).toBe(false);
      await page.choose("Bissap");
      expect(document.documentElement.dataset["imprime"]).toBe("bissap");
    } finally {
      await page.unmount();
    }
  });

  it("preserves the selected project, artwork and server state when the palette changes", async () => {
    const page = await mount();
    try {
      expect(page.host.querySelectorAll("[data-server]")).toHaveLength(11);
      const art = () => page.host.querySelector("[data-slot=imprime] svg")?.outerHTML;
      const initial = art();
      await page.choose("observability");
      const print = art();
      expect(print).toContain('aria-hidden="true"');
      expect(print).not.toBe(initial);
      await page.choose("Lagune");
      expect(document.documentElement.dataset["imprime"]).toBe("lagune");
      expect(art()).toEqual(print);
      expect(page.host.textContent).toContain("Halted");
      await page.choose("auth");
      expect(page.host.textContent).toContain("No servers yet");
      await page.choose("observability");
      expect(art()).toEqual(print);
    } finally {
      await page.unmount();
    }
  });

  it("reserves row highlights for failures and unexpected stops", async () => {
    const page = await mount();
    const row = (name: string) =>
      [...page.host.querySelectorAll("[data-server]")].find((el) =>
        el.textContent?.startsWith(name),
      );
    try {
      expect(row("testing")?.className).not.toContain(STATUS_HIGHLIGHT.warn);
      const survivalBadge = row("survival")?.querySelector('[data-slot="badge"]')?.textContent;
      expect(survivalBadge).toContain("Running");
      expect(survivalBadge).toContain("9d");
      await page.choose("observability");
      expect(row("grafana")?.className).toContain(STATUS_HIGHLIGHT.danger);
      expect(row("collector")?.className).toContain(STATUS_HIGHLIGHT.warn);
      expect(row("collector")?.textContent).toContain("Unexpected stop");
      expect(row("prometheus")?.className).not.toContain(STATUS_HIGHLIGHT.danger);
    } finally {
      await page.unmount();
    }
  });

  it("keeps the readings and state in the mobile row and the meters in details", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("767px"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const page = await mount();
    try {
      expect(page.host.querySelectorAll("[data-phone-directory] li")).toHaveLength(9);
      expect(page.host.querySelector("nav")?.textContent).toBe("FleetActivity");
      const jump = page.host.querySelector('[aria-label="Jump to server"]');
      expect(jump?.closest("nav")).toBeNull();
      expect(jump?.getAttribute("aria-haspopup")).toBe("dialog");
      await page.choose("Activity");
      expect(page.host.querySelector("nav [aria-current]")?.textContent).toBe("Activity");
      await page.choose("Fleet");
      await page.choose("mindustry");
      expect(page.host.querySelector("nav")?.textContent).toBe("ServersActivityAccess");
      expect(page.host.querySelectorAll("[data-phone-server]")).toHaveLength(11);
      await page.choose("Back to Fleet");
      await page.choose("observability");
      const rows = page.host.querySelectorAll("[data-phone-server]");
      expect(rows[0]?.className).toContain(STATUS_HIGHLIGHT.danger);
      expect(rows[1]?.className).toContain(STATUS_HIGHLIGHT.warn);
      await page.choose("Back to Fleet");
      await page.choose("mindustry");
      const row = [...page.host.querySelectorAll("[data-phone-server] button")].find((button) =>
        button.textContent?.startsWith("survival"),
      );
      expect(row?.textContent).toContain("RAM 82%");
      expect(row?.textContent).toContain("Running");
      expect(page.host.querySelector('[role="meter"]')).toBeNull();
      await page.choose("survival");
      expect(document.querySelectorAll('[role="dialog"] [role="meter"]')).toHaveLength(2);
    } finally {
      await page.unmount();
    }
  });

  it("keeps both ways of setting CPU tied to the same budget warning", async () => {
    const page = await mount();
    try {
      await page.choose("Controls");
      const panel = page.host.querySelector("[data-allocation]");
      if (!panel) throw new Error("Missing allocation example");
      const range = panel.querySelector<HTMLInputElement>('input[type="range"]');
      const exact = panel.querySelector<HTMLInputElement>('input[type="number"]');
      const note = range?.getAttribute("aria-describedby");
      expect(note).toBeTruthy();
      expect(note).toBe(exact?.getAttribute("aria-describedby"));
      expect(panel.textContent).toContain("2 of 4 cores left");
      await act(async () => panel.querySelector<HTMLButtonElement>("[data-over]")?.click());
      expect(exact?.value).toBe("8");
      expect(range?.getAttribute("aria-invalid")).toBe("true");
      expect(range?.getAttribute("aria-valuetext")).toBe("8 cores");
      expect(document.getElementById(note ?? "")?.textContent).toContain("Exceeds");
    } finally {
      await page.unmount();
    }
  });

  it("keeps the exact CPU amount when toggling Unlimited", async () => {
    const page = await mount();
    try {
      await page.choose("Controls");
      const panel = page.host.querySelector("[data-budget-fields]");
      if (!panel) throw new Error("Missing budget-fields example");
      const range = panel.querySelector<HTMLInputElement>('input[type="range"]');
      const exact = panel.querySelector<HTMLInputElement>('input[type="number"]');
      expect(panel.querySelectorAll('[role="checkbox"]')).toHaveLength(3);
      const toggle = panel.querySelector<HTMLInputElement>('input[type="checkbox"]');
      if (!exact || !toggle) throw new Error("Missing control");
      expect(toggle.checked).toBe(false);
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          exact,
          "3.25",
        );
        exact.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => toggle.click());
      expect(toggle.checked).toBe(true);
      expect(exact.value).toBe("3.25");
      expect(exact.disabled).toBe(true);
      expect(range?.getAttribute("aria-valuetext")).toBe("Unlimited");
      await act(async () => toggle.click());
      expect(toggle.checked).toBe(false);
      expect(exact.disabled).toBe(false);
      expect(range?.getAttribute("aria-valuetext")).toBe("3.25 cores");
    } finally {
      await page.unmount();
    }
  });

  it("tabs through the budget in the order it reads", async () => {
    const page = await mount();
    const order = () =>
      [
        ...page.host.querySelectorAll(
          `[data-budget-fields] [data-budget-row]:first-child :is([role="checkbox"], input:not([tabindex="-1"]))`,
        ),
      ].map((el) => el.getAttribute("role") ?? el.getAttribute("type"));
    try {
      await page.choose("Controls");
      expect(order()).toEqual(["range", "number", "checkbox"]);
    } finally {
      await page.unmount();
    }
  });

  it("keeps keyboard focus on the recovery action in both directions", async () => {
    const page = await mount();
    try {
      await page.choose("Feedback");
      await page.choose("Try again");
      expect(document.activeElement?.textContent).toBe("Simulate failure");
      await page.choose("Simulate failure");
      expect(document.activeElement?.textContent).toBe("Try again");
    } finally {
      await page.unmount();
    }
  });

  it("distinguishes no matches from an empty project and opens the first result on Enter", async () => {
    const page = await mount();
    try {
      const input = page.host.querySelector<HTMLInputElement>('input[aria-label="Filter servers"]');
      if (!input) throw new Error("Missing filter");
      const type = (value: string) =>
        act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
            input,
            value,
          );
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
      await type("missing");
      expect(page.host.textContent).toContain("No matching servers");
      await page.choose("Clear filter");
      expect(input.value).toBe("");
      expect(document.activeElement).toBe(input);
      await type("SURV");
      expect(page.host.querySelectorAll("[data-server]")).toHaveLength(1);
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      const dialog = document.querySelector("[role=dialog]");
      expect(dialog?.textContent).toContain("survival");
      expect(dialog?.textContent).toContain("82%");
      expect(dialog?.querySelector("[data-slot=imprime] svg")?.innerHTML).toEqual(
        page.host.querySelector("[data-slot=imprime] svg")?.innerHTML,
      );
    } finally {
      await page.unmount();
    }
  });
});
