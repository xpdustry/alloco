import { QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createQueryClient } from "../api/queryClient.ts";
import { json, setMobile } from "../test/dom.ts";
import { PushedSlotContext } from "../ui/ScreenHeader.tsx";
import { FileEditor } from "./FileEditor.tsx";
import { FileScreen } from "./fileScreen.ts";

const PATH = "/data/server.properties";
const TEXT = "motd=Hello\nport=25565\n";

const serve = (write: "allow" | "deny" = "allow") => {
  const written: Array<string> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname === "/v1/me") return json({ person: { id: "usr_1" } });
    if (url.pathname === "/v1/checks") {
      const { checks }: { checks: ReadonlyArray<unknown> } = await request.json();
      return json({
        decisions: checks.map(() => ({ status: write, missing: [], reason: "Read only." })),
      });
    }
    if (request.method === "PUT") {
      written.push(url.searchParams.get("path") ?? "");
      return json({ version: '"2"' });
    }
    return new Response(TEXT, { headers: { etag: '"1"' } });
  });
  return written;
};

const settle = () => act(async () => vi.advanceTimersByTimeAsync(50));

const press = async (target: Element) => {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
  await settle();
};

const named = (role: string, name: string) => {
  const found = [...document.querySelectorAll(role)].find(
    (each) => (each.getAttribute("aria-label") ?? each.textContent?.trim()) === name,
  );
  if (found === undefined) throw new Error(`no ${role} named ${name}`);
  return found;
};

const button = (name: string) => named("button", name);
const entry = async (name: string) => {
  await press(button("More file actions"));
  return named("[role^=menuitem]", name);
};
const entries = async () => {
  await press(button("More file actions"));
  return [...document.querySelectorAll("[role^=menuitem]")].map((each) => each.textContent);
};

/** A draft kept from before, so the editor opens with unsaved changes. */
const keepDraft = async (text: string) => {
  const { keptFamily, keyOf } = await import("../api/kept.ts");
  const { sessionDrafts } = await import("../drafts/sessionDraft.ts");
  sessionDrafts(keptFamily).write(keyOf("usr_1", "unt_1", PATH), {
    base: { file: { kind: "text", text: TEXT, bom: false, eol: "\n" }, version: '"1"' },
    text,
  });
};

const render = async (
  pin: { pinned: boolean; onToggle: () => void } | null = null,
  within: (editor: ReactNode) => ReactNode = (editor) => editor,
) => {
  const onOpen = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = createQueryClient({ retryDelay: 0 });
  // The draft's owner is known by the time a person can open a file.
  client.setQueryData(["me"], { person: { id: "usr_1" } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        {within(
          <FileEditor
            unit="unt_1"
            path={PATH}
            size={21}
            pin={pin}
            onClose={() => {}}
            onOpen={onOpen}
          />,
        )}
      </QueryClientProvider>,
    ),
  );
  // The editor itself is a chunk of its own.
  await act(async () => {
    await import("../ui/CodeMirrorEditor.tsx");
  });
  await settle();
  return { host, onOpen, unmount: () => act(async () => root.unmount()) };
};

/** The editor as a phone shows it: its actions in the screen's header, over the tree it came from. */
const renderPhone = async (pin: { pinned: boolean; onToggle: () => void } | null = null) => {
  setMobile(true);
  const bar = document.body.appendChild(document.createElement("header"));
  const onTree = vi.fn();
  const rendered = await render(pin, (editor) => (
    <PushedSlotContext value={{ bar, up: { to: "/files", label: "/data" } }}>
      <FileScreen value={{ onTree }}>{editor}</FileScreen>
    </PushedSlotContext>
  ));
  return { ...rendered, bar, onTree };
};

const text = () => [...document.querySelectorAll(".cm-line")].map((line) => line.textContent);

describe("an open file", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("offers its actions from one menu, unsaved or not", async () => {
    serve();
    const { unmount } = await render();
    expect(await entries()).toEqual(["Find in file", "Download", "Save as…"]);
    expect([...document.querySelectorAll("button")].map((each) => each.textContent)).not.toContain(
      "Discard",
    );
    await unmount();
  });

  it("reverts to the file on disk once discarding is confirmed", async () => {
    serve();
    await keepDraft("motd=Changed\n");
    const { unmount } = await render();
    expect(text()[0]).toBe("motd=Changed");
    await press(button("Discard"));
    await press(button("Keep editing"));
    expect(text()[0]).toBe("motd=Changed");
    await press(button("Discard"));
    await press(button("Discard changes"));
    expect(text()[0]).toBe("motd=Hello");
    expect(document.querySelector("[role=alertdialog]")).toBeNull();
    expect(document.body.textContent).not.toContain("Unsaved");
    expect(document.activeElement).not.toBe(document.body);
    await unmount();
  });

  it("ignores Ctrl+S inside Save as and Discard dialogs", async () => {
    const written = serve();
    await keepDraft("motd=Changed\n");
    const { unmount } = await render();
    const ctrlS = () => new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true });

    await press(await entry("Save as…"));
    const saveAsInput = document.querySelector("[role=dialog] input");
    if (!saveAsInput) throw new Error("no save as input");
    await act(async () => {
      saveAsInput.dispatchEvent(ctrlS());
    });
    await settle();
    expect(written).toEqual([]);
    await press(button("Cancel"));

    await press(button("Discard"));
    const discardBtn = button("Discard changes");
    await act(async () => {
      discardBtn.dispatchEvent(ctrlS());
    });
    await settle();
    expect(written).toEqual([]);
    await unmount();
  });

  it("saves a copy from the menu", async () => {
    const written = serve();
    const { onOpen, unmount } = await render();
    await press(await entry("Save as…"));
    const dialog = document.querySelector("[role=dialog]");
    const field = dialog?.querySelector("input");
    if (dialog === null || !field) throw new Error("no save as dialog");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        field,
        "copy.properties",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const save = [...dialog.querySelectorAll("button")].find((each) => each.textContent === "Save");
    if (save === undefined) throw new Error("no save button");
    await act(async () => save.click());
    await settle();
    expect(written).toEqual(["/data/copy.properties"]);
    expect(onOpen).toHaveBeenCalledWith("/data/copy.properties", TEXT.length);
    await unmount();
  });

  it("explains why a copy cannot be saved without permission", async () => {
    serve("deny");
    const { unmount } = await render();
    const save = await entry("Save as…Read only.");
    expect(save.getAttribute("aria-disabled")).toBe("true");
    await unmount();
  });

  it("finds text from the menu, with the field focused", async () => {
    serve();
    const { unmount } = await render();
    await press(await entry("Find in file"));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Find");
    await unmount();
  });

  it("keeps long lines unwrapped by default, toggled in place from beside the menu", async () => {
    serve();
    await keepDraft("motd=Changed\n");
    const { unmount } = await render();
    const editor = document.querySelector(".cm-content");
    expect(editor?.classList.contains("cm-lineWrapping")).toBe(false);
    const wrap = button("Wrap long lines");
    expect(wrap.getAttribute("aria-pressed")).toBe("false");
    // The toggle sits immediately before the file's menu.
    expect(wrap.nextElementSibling).toBe(button("More file actions"));
    await press(wrap);
    expect(document.querySelector(".cm-content")).toBe(editor);
    expect(editor?.classList.contains("cm-lineWrapping")).toBe(true);
    expect(text()[0]).toBe("motd=Changed");
    expect(localStorage.getItem("alloco_files_wrap")).toBe("on");
    expect(wrap.getAttribute("aria-pressed")).toBe("true");
    await press(wrap);
    expect(localStorage.getItem("alloco_files_wrap")).toBe("off");
    expect(editor?.classList.contains("cm-lineWrapping")).toBe(false);
    await unmount();
  });

  it("keeps wrapping long lines when this browser turned wrapping on", async () => {
    serve();
    localStorage.setItem("alloco_files_wrap", "on");
    const { unmount } = await render();
    expect(document.querySelector(".cm-content")?.classList.contains("cm-lineWrapping")).toBe(true);
    expect(button("Wrap long lines").getAttribute("aria-pressed")).toBe("true");
    await unmount();
  });

  it("pins beside the wrap toggle on the desktop", async () => {
    serve();
    const { unmount } = await render({ pinned: false, onToggle: vi.fn() });
    expect(button("Pin file").nextElementSibling).toBe(button("Wrap long lines"));
    expect(await entries()).not.toContain("Pin file");
    await unmount();
  });

  it("gives a phone's header the name, Find and a menu of the rest", async () => {
    serve();
    const onToggle = vi.fn();
    const { bar, onTree, unmount } = await renderPhone({ pinned: true, onToggle });
    expect(bar.querySelector("h1")?.textContent).toBe("server.properties");
    expect(bar.querySelector("a")?.getAttribute("aria-label")).toBe("Back to /data");
    expect(bar.contains(button("Find in file"))).toBe(true);
    // Lines wrap on a phone until someone chooses otherwise.
    expect(document.querySelector(".cm-lineWrapping")).not.toBeNull();
    await press(await entry("Wrap long lines"));
    expect(document.querySelector(".cm-lineWrapping")).toBeNull();
    expect(localStorage.getItem("alloco_files_wrap")).toBe("off");
    await press(await entry("Unpin file"));
    expect(onToggle).toHaveBeenCalledOnce();
    await press(await entry("Show file tree"));
    expect(onTree).toHaveBeenCalledOnce();
    // Nothing to save yet, so nothing offers to.
    expect(() => button("Save")).toThrow();
    await unmount();
  });

  it("offers a phone Save once there is something to save, and Discard from the menu", async () => {
    serve();
    await keepDraft("motd=Changed\n");
    const { bar, unmount } = await renderPhone();
    expect(bar.textContent).toContain("Unsaved changes");
    expect(button("Save")).toBeDefined();
    expect(button("Save and restart")).toBeDefined();
    await press(await entry("Discard changes…"));
    await press(button("Keep editing"));
    expect(text()[0]).toBe("motd=Changed");
    await press(await entry("Discard changes…"));
    await press(button("Discard changes"));
    expect(text()[0]).toBe("motd=Hello");
    expect(() => button("Save")).toThrow();
    expect(bar.textContent).not.toContain("Unsaved changes");
    await unmount();
  });

  it("tells a phone's reader why the file cannot be changed", async () => {
    serve("deny");
    const { host, unmount } = await renderPhone();
    expect(host.textContent).toContain("Read only.");
    expect(() => button("Save")).toThrow();
    await unmount();
  });
});
