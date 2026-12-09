import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Dialog } from "./Dialog.tsx";
import { Menu } from "./Menu.tsx";

declare global {
  // React reads this global to know it runs under a test.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function Opener({ onClosed }: { readonly onClosed: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Menu
        label="Actions"
        entries={[{ key: "rename", label: "Rename…", onSelect: () => setOpen(true) }]}
      />
      <Dialog
        open={open}
        title="Rename"
        onClose={() => {
          onClosed();
          setOpen(false);
        }}
      >
        <input aria-label="Name" />
      </Dialog>
    </>
  );
}

const press = (target: Element) =>
  act(async () => {
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });

/** Lets the menu and the dialog finish what they deferred: focus hand-back, unmounting. */
const settled = () => act(async () => vi.runAllTimersAsync());

describe("a dialog opened from a menu entry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("stays open once the menu that opened it has closed and handed focus back", async () => {
    let closed = 0;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(<Opener onClosed={() => (closed += 1)} />));
    const trigger = document.body.querySelector("button[aria-label=Actions]");
    if (trigger === null) throw new Error("the menu has no trigger");
    await press(trigger);
    await settled();
    const entry = document.body.querySelector("[role=menuitem]");
    if (entry === null) throw new Error("the menu did not open");
    await press(entry);
    await settled();
    expect(document.body.querySelector("[role=menuitem]")).toBeNull();
    expect(document.body.querySelector("[role=dialog] input")).not.toBeNull();
    expect(closed).toBe(0);
    // A press inside the dialog is not a press outside it.
    const field = document.body.querySelector("[role=dialog] input");
    if (field !== null) await press(field);
    await settled();
    expect(document.body.querySelector("[role=dialog]")).not.toBeNull();
    expect(closed).toBe(0);
    await act(async () => root.unmount());
  });
});
