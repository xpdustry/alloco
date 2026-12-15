import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { ResourceSlider } from "./ResourceSlider.tsx";
import { TooltipProvider } from "./shadcn/tooltip.tsx";

describe("ResourceSlider", () => {
  it.each([
    ["3", "ArrowRight", "4"],
    ["3", "ArrowLeft", "2"],
    ["2.5", "ArrowDown", "2"],
    ["6", "ArrowUp", "8"],
    ["", "ArrowRight", "0.5"],
    ["0.1", "ArrowRight", "0.5"],
    ["12", "ArrowLeft", "8"],
    ["3", "Home", "0.5"],
    ["3", "End", "8"],
  ])("moves from %s with %s to %s", async (value, key, expected) => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const change = vi.fn();
    try {
      await act(async () =>
        root.render(
          <ResourceSlider
            label="CPU"
            unit="cores"
            stops={[0.5, 1, 2, 4, 8]}
            value={value}
            onChange={change}
          />,
        ),
      );
      const range = host.querySelector('input[type="range"]');
      await act(async () => {
        range?.dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
        );
      });
      expect(change).toHaveBeenCalledExactlyOnceWith(expected);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders label info behind a toggleable info button instead of a note line below the slider", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <TooltipProvider>
            <ResourceSlider
              label="Processes"
              unit="procs"
              stops={[256, 512, 1024]}
              value="512"
              info="Includes threads"
              onChange={() => {}}
            />
          </TooltipProvider>,
        ),
      );
      expect(host.querySelector("p")).toBeNull();
      const infoButton = host.querySelector<HTMLButtonElement>(
        'button[aria-label="About processes"]',
      );
      expect(infoButton).not.toBeNull();
      expect(host.querySelector('input[type="range"]')?.getAttribute("aria-description")).toBe(
        "Includes threads",
      );
      expect(host.querySelector('input[type="number"]')?.getAttribute("aria-description")).toBe(
        "Includes threads",
      );
      await act(async () => {
        infoButton?.click();
      });
      expect(document.querySelector('[data-slot="popover-content"]')?.textContent).toBe(
        "Includes threads",
      );
      await act(async () => {
        infoButton?.click();
      });
      expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("preserves acronyms in info button labels and direct label children on budget rows", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <TooltipProvider>
            <ResourceSlider
              label="CPU"
              unit="cores"
              stops={[1, 2, 4]}
              value="2"
              info="Counts against the budget."
              onChange={() => {}}
            />
            <ResourceSlider
              label="Memory"
              unit="GiB"
              stops={[1, 2, 4]}
              value="2"
              unlimited={false}
              onUnlimitedChange={() => {}}
              onChange={() => {}}
            />
          </TooltipProvider>,
        ),
      );
      expect(host.querySelector('button[aria-label="About CPU"]')).not.toBeNull();
      const budgetRow = host.querySelector("[data-budget-row]");
      expect(budgetRow?.querySelector(":scope > label")?.textContent).toBe("Memory");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
