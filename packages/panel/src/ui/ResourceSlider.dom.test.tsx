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

  it("describes both inputs and toggles their help", async () => {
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

  it("links both CPU inputs to the same budget warning", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <TooltipProvider>
            <ResourceSlider
              label="CPU"
              unit="cores"
              stops={[1, 2, 4, 8]}
              value="8"
              available={4}
              info="Counts against the budget."
              onChange={() => {}}
            />
          </TooltipProvider>,
        ),
      );
      expect(host.querySelector('button[aria-label="About CPU"]')).not.toBeNull();
      const range = host.querySelector('input[type="range"]');
      const exact = host.querySelector('input[type="number"]');
      const note = range?.getAttribute("aria-describedby");
      expect(note).toBeTruthy();
      expect(exact?.getAttribute("aria-describedby")).toBe(note);
      expect(range?.getAttribute("aria-invalid")).toBe("true");
      expect(document.getElementById(note ?? "")?.textContent).toContain("Exceeds");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
