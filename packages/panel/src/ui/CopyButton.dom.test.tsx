import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { CopyableValue, CopyField } from "./CopyButton.tsx";
import { TooltipProvider } from "./shadcn/tooltip.tsx";
import * as Toaster from "./Toaster.tsx";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it("copies the full digest from its short text without a copy icon hint", async () => {
  vi.useFakeTimers();
  const writeText = vi.fn(async (_text: string) => undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const digest = "registry.test/image@sha256:" + "a".repeat(64);
  try {
    await act(async () =>
      root.render(
        <TooltipProvider>
          <CopyableValue
            text={digest}
            what="Image digest"
            shown="sha256:aaa…"
            className="text-muted-foreground"
            truncate
          />
        </TooltipProvider>,
      ),
    );
    const button = host.querySelector("button");
    if (!button) throw new Error("Missing digest button");
    expect(button.textContent).toBe("sha256:aaa…");
    expect(button.className).toContain("data-copied:text-success-foreground");
    expect(button.querySelector('[data-slot="copy-icon"]')).toBeNull();
    expect(button.hasAttribute("data-copied")).toBe(false);
    await act(async () => button.querySelector("span")?.click());
    expect(button.hasAttribute("data-copied")).toBe(true);
    expect(button.querySelector('[data-slot="copy-check"]')).toBeNull();
    vi.advanceTimersByTime(900);
    await act(async () => {
      button.click();
    });
    expect(writeText.mock.calls).toEqual([[digest], [digest]]);
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(button.hasAttribute("data-copied")).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    expect(button.hasAttribute("data-copied")).toBe(false);
    expect(button.textContent).toBe("sha256:aaa…");
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps copy feedback on the mount path that was actually copied", async () => {
  vi.useFakeTimers();
  const pending = Promise.withResolvers<void>();
  const writeText = vi.fn(() => pending.promise);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const show = (path: string) =>
    act(async () =>
      root.render(
        <TooltipProvider>
          <CopyableValue what="Mount path" text={path} truncate />
        </TooltipProvider>,
      ),
    );
  const copied = () => host.querySelector("button")?.hasAttribute("data-copied") ?? false;
  try {
    await show("/plugins");
    await act(async () => host.querySelector("button")?.click());
    await show("/opt/server/plugins");
    await act(async () => pending.resolve());
    expect(copied()).toBe(false);
    await act(async () => host.querySelector("button")?.click());
    expect(copied()).toBe(true);
    await show("/data/plugins");
    expect(copied()).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps a one-time value selectable when the clipboard is unavailable", async () => {
  vi.stubGlobal("navigator", {});
  const toast = vi.spyOn(Toaster, "toast");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<CopyField text="sample" what="Token" />));
    await act(async () => host.querySelector("code")?.click());
    expect(host.querySelector("code")?.textContent).toBe("sample");
    expect(host.querySelector("code")?.closest("button")).toBeNull();
    expect(host.querySelector("button")?.getAttribute("aria-describedby")).toBe(
      host.querySelector("code")?.id,
    );
    expect(host.querySelector('[data-slot="copy-check"]')).toBeNull();
    expect(host.querySelector('[data-slot="copy-icon"]')).not.toBeNull();
    expect(toast).toHaveBeenCalledWith(
      "danger",
      "Could not copy to clipboard",
      "Copy the token manually.",
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it("selects a copied value only when the clipboard is unavailable", async () => {
  const select = vi.spyOn(Selection.prototype, "selectAllChildren");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const press = () => act(async () => host.querySelector("button")?.click());
  try {
    await act(async () =>
      root.render(
        <TooltipProvider>
          <CopyableValue text="paper:25565" what="Address" />
        </TooltipProvider>,
      ),
    );
    vi.stubGlobal("navigator", { clipboard: { writeText: async () => undefined } });
    await press();
    expect(select).not.toHaveBeenCalled();
    vi.stubGlobal("navigator", {});
    await press();
    expect(select).toHaveBeenCalledExactlyOnceWith(host.querySelector("button > span"));
  } finally {
    await act(async () => root.unmount());
  }
});

it("wraps a value like prose without ending a line on a flag's dash", async () => {
  const writeText = vi.fn(async (_text: string) => undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const flags =
    "-Xmx2g --add-opens=java.base/java.lang=ALL-UNNAMED -XX:+UseG1GC a - b" + "-".repeat(90) + "x";
  try {
    await act(async () =>
      root.render(
        <TooltipProvider>
          <CopyableValue text={flags} what="JAVA_OPTS value" wrap="clamped" />
        </TooltipProvider>,
      ),
    );
    const text = host.querySelector<HTMLElement>("[data-slot=copy-text]");
    expect(text?.textContent).toBe(flags);
    expect(text?.className).toContain("line-clamp-3");
    expect(text?.className).toContain("wrap-anywhere");
    expect(
      [...(text?.querySelectorAll(".whitespace-nowrap") ?? [])].map((each) => each.textContent),
    ).toEqual(["-X", "--a", "-o", "-U", "-X"]);
    // What is shown is the value itself, so a selection copies as the browser selected it.
    const copied = new Event("copy", { bubbles: true, cancelable: true });
    text?.dispatchEvent(copied);
    expect(copied.defaultPrevented).toBe(false);
    await act(async () => text?.click());
    expect(writeText).toHaveBeenCalledWith(flags);
  } finally {
    await act(async () => root.unmount());
  }
});
