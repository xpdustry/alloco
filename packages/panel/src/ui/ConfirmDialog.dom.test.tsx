import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConfirmDialog } from "./ConfirmDialog.tsx";
import * as Toaster from "./Toaster.tsx";

const typed = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

const open = async () => {
  const confirmed = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <ConfirmDialog
        title="Delete pvp-test?"
        confirmLabel="Delete pvp-test"
        typeToConfirm="pvp-test"
        pending={false}
        onConfirm={confirmed}
        onClose={() => undefined}
      >
        <p>This cannot be undone.</p>
      </ConfirmDialog>,
    ),
  );
  const button = (name: string) =>
    [...document.body.querySelectorAll("button")].find(
      (each) => each.textContent?.trim() === name || each.getAttribute("aria-label") === name,
    );
  const input = document.body.querySelector<HTMLInputElement>(
    'input[aria-label="Type pvp-test to confirm"]',
  );
  if (input === null) throw new Error("the dialog asks for no name");
  return { root, confirmed, button, input };
};

describe("ConfirmDialog", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("copies the name from its chip and flashes that it did", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const dialog = await open();
    const chip = dialog.button("Copy pvp-test");
    expect(chip?.textContent).toBe("pvp-test");
    await act(async () => chip?.focus());
    await act(async () => chip?.click());
    expect(writeText).toHaveBeenCalledWith("pvp-test");
    expect(chip?.textContent).toBe("pvp-test");
    expect(chip?.querySelector('[data-slot="copy-icon"]')).toBeNull();
    expect(chip?.hasAttribute("data-copied")).toBe(true);
    await act(async () => dialog.root.unmount());
  });

  it("shows a fallback toast instead of throwing when the clipboard API is unavailable", async () => {
    vi.stubGlobal("navigator", {});
    const toasted = vi.spyOn(Toaster, "toast");
    const dialog = await open();
    const chip = dialog.button("Copy pvp-test");
    await act(async () => chip?.click());
    expect(toasted).toHaveBeenCalledWith(
      "danger",
      "Could not copy to clipboard",
      "Select the name and type it instead.",
    );
    expect(chip?.textContent).toBe("pvp-test");
    toasted.mockRestore();
    await act(async () => dialog.root.unmount());
  });

  it("deletes only once the exact name is typed", async () => {
    const dialog = await open();
    const go = dialog.button("Delete pvp-test");
    expect(go?.disabled).toBe(true);
    await act(async () => typed(dialog.input, "pvp-tes"));
    expect(go?.disabled).toBe(true);
    await act(async () => typed(dialog.input, "  pvp-test  "));
    expect(go?.disabled).toBe(true);
    await act(async () => typed(dialog.input, "pvp-test"));
    expect(go?.disabled).toBe(false);
    await act(async () => go?.click());
    expect(dialog.confirmed).toHaveBeenCalledOnce();
    await act(async () => dialog.root.unmount());
  });
});
