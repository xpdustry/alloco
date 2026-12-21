import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { CopyValue } from "./CopyValue.tsx";
import { TooltipProvider } from "./shadcn/tooltip.tsx";
import * as Toaster from "./Toaster.tsx";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it("copies the full digest from its short text and turns the glyph into a check", async () => {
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
          <CopyValue
            text={digest}
            what="Image digest"
            shown="sha256:aaa…"
            className="text-muted-foreground"
          />
        </TooltipProvider>,
      ),
    );
    const button = host.querySelector("button");
    if (!button) throw new Error("Missing digest button");
    expect(button.textContent).toBe("sha256:aaa…");
    const glyph = () => button.querySelector("svg")?.dataset["slot"];
    expect(glyph()).toBe("copy-icon");
    await act(async () => button.querySelector("span")?.click());
    expect(glyph()).toBe("copy-check");
    vi.advanceTimersByTime(900);
    await act(async () => {
      button.click();
    });
    expect(writeText.mock.calls).toEqual([[digest], [digest]]);
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(glyph()).toBe("copy-check");
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    expect(glyph()).toBe("copy-icon");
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
          <CopyValue what="Mount path" text={path} />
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

it("selects a one-time value when the clipboard refuses, and never repeats it", async () => {
  vi.stubGlobal("navigator", {});
  const toast = vi.spyOn(Toaster, "toast");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<CopyValue text="sample" what="Token" long="frame" />));
    const button = host.querySelector("button");
    await act(async () => {
      button?.focus();
      button?.click();
    });
    expect(window.getSelection()?.toString()).toBe("sample");
    expect(host.querySelector('[data-slot="copy-check"]')).toBeNull();
    expect(toast).toHaveBeenCalledWith(
      "danger",
      "Could not copy to clipboard",
      "Copy the token manually.",
    );
    expect(document.body.textContent).toBe("sample");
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
          <CopyValue text="paper:25565" what="Address" />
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

it("copies a cut value from its text and unfolds it from its chevron alone", async () => {
  const writeText = vi.fn(async (_text: string) => undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const flags =
    "-Xmx2g --add-opens=java.base/java.lang=ALL-UNNAMED -XX:+UseG1GC a - b\n" +
    "-".repeat(90) +
    "x";
  try {
    await act(async () =>
      root.render(
        <TooltipProvider>
          <CopyValue text={flags} what="JAVA_OPTS value" long="unfold" />
        </TooltipProvider>,
      ),
    );
    const [value, toggle] = host.querySelectorAll("button");
    await act(async () => value?.click());
    expect(writeText).toHaveBeenCalledWith(flags);
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle?.click());
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(writeText).toHaveBeenCalledOnce();
    const text = document.getElementById(value?.getAttribute("aria-describedby") ?? "");
    expect(text?.textContent).toBe(flags);
    expect(
      [...(text?.querySelectorAll(".inline-block") ?? [])].map((each) => each.textContent),
    ).toEqual(["-Xmx2g", "--add-opens=java.base/java.lang=ALL-UNNAMED", "-XX:+UseG1GC"]);
  } finally {
    await act(async () => root.unmount());
  }
});
