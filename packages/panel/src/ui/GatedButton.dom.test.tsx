import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GatedButton } from "./GatedButton.tsx";

declare global {
  // React reads this global to know it runs under a test.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const DENIED = { allowed: false, reason: "Only owners can rename the organisation." };
const OPEN = { allowed: true, reason: null };

const mount = async (gate: { readonly allowed: boolean; readonly reason: string | null }) => {
  const clicked = vi.fn();
  const submitted = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  await act(async () =>
    createRoot(host).render(
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submitted();
        }}
      >
        <GatedButton gate={gate} type="submit" onClick={clicked}>
          Save
        </GatedButton>
      </form>,
    ),
  );
  const button = host.querySelector("button");
  if (button === null) throw new Error("no button");
  return { button, clicked, submitted };
};

describe("GatedButton", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("keeps a denied button focusable, describes it by the reason, and shows it on focus", async () => {
    const { button } = await mount(DENIED);
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    await act(async () => button.focus());
    expect(document.activeElement).toBe(button);
    expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toBe(
      DENIED.reason,
    );
    const described = document.getElementById(button.getAttribute("aria-describedby") ?? "");
    expect(described?.textContent).toBe(DENIED.reason);
  });

  it("neither clicks nor submits while denied, and does both once allowed", async () => {
    const denied = await mount(DENIED);
    await act(async () => denied.button.click());
    expect(denied.clicked).not.toHaveBeenCalled();
    expect(denied.submitted).not.toHaveBeenCalled();

    const open = await mount(OPEN);
    expect(open.button.hasAttribute("aria-describedby")).toBe(false);
    await act(async () => open.button.click());
    expect(open.clicked).toHaveBeenCalledOnce();
    expect(open.submitted).toHaveBeenCalledOnce();
  });
});
