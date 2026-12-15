import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { LadderEditor, type Tiers } from "./Ladder.tsx";

declare global {
  // React reads this global to know it runs under a test.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<() => void> = [];
afterEach(() => mounted.splice(0).forEach((unmount) => unmount()));

const render = (tiers: Tiers, disabled = false) => {
  const onChange = vi.fn<(tiers: Tiers) => void>();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      <TooltipProvider>
        <LadderEditor tiers={tiers} disabled={disabled} onChange={onChange} />
      </TooltipProvider>,
    ),
  );
  mounted.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  const range = host.querySelector<HTMLInputElement>('input[aria-label="Daily backups kept"]');
  if (range === null) throw new Error("Daily range not rendered");
  return { range, onChange };
};

const touch = (range: HTMLInputElement, type: string, x: number, y: number) =>
  act(() => {
    range.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        pointerId: 7,
        pointerType: "touch",
        isPrimary: true,
        button: 0,
        clientX: x,
        clientY: y,
      }),
    );
  });

// Chromium may move a native range on touch-down, before it knows the touch is a scroll.
const nativeInput = (range: HTMLInputElement, value: number) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
      range,
      String(value),
    );
    range.dispatchEvent(new Event("input", { bubbles: true }));
  });

describe("LadderEditor retention range", () => {
  it("ignores a vertical swipe that starts on the track", () => {
    const { range, onChange } = render({ daily: 7 });
    touch(range, "pointerdown", 0, 0);
    nativeInput(range, 8);
    touch(range, "pointermove", 2, 40);
    touch(range, "pointercancel", 2, 40);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("picks the tapped stop on touch", () => {
    // happy-dom has no layout, so every tap lands at the track's end.
    const { range, onChange } = render({ daily: 7 });
    touch(range, "pointerdown", 0, 0);
    nativeInput(range, 8);
    touch(range, "pointerup", 0, 2);
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ daily: 30 });
  });

  it("still follows keyboard and mouse input outside touch", () => {
    const { range, onChange } = render({ daily: 7 });
    nativeInput(range, 7);
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ daily: 14 });
  });

  it("ignores touch while disabled", () => {
    const { range, onChange } = render({ daily: 7 }, true);
    expect(range.disabled).toBe(true);
    touch(range, "pointerdown", 0, 0);
    touch(range, "pointerup", 0, 0);
    expect(onChange).not.toHaveBeenCalled();
  });
});
