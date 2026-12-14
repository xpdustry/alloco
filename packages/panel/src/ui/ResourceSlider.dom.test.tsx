import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { ResourceSlider } from "./ResourceSlider.tsx";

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
});
