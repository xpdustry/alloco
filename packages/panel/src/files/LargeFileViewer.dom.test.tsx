import { Bytes } from "@alloco/contract/pure";
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { keptFamily, keyOf } from "../api/kept.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { sessionDrafts } from "../drafts/sessionDraft.ts";
import { json, typed } from "../test/dom.ts";
import { FileEditor } from "./FileEditor.tsx";

const LOG = "/data/logs/latest.log";
const LINE_BYTES = 32;

/** Numbered lines past the editor's limit, 32 bytes each, one an error. */
const logOf = (bytes: number) => {
  const lines = Array.from({ length: Math.ceil(bytes / LINE_BYTES) }, (_, index) => {
    const number = String(index + 1).padStart(7, "0");
    const text =
      index + 1 === 123_457 ? `ERROR ${number} disk is full!!` : `line ${number} all is well`;
    return `${text.padEnd(LINE_BYTES - 1, ".")}\n`;
  });
  return new TextEncoder().encode(lines.join(""));
};

const HIT = {
  line: 123_457,
  offset: 123_456 * LINE_BYTES,
  text: "ERROR 0123457 disk is full!!...",
  from: 14,
  to: 18,
  clippedBefore: false,
  clippedAfter: false,
};

/** Answers like a node holding `file` at every path, recording the file routes read. */
const serve = (file: Uint8Array) => {
  const read: Array<string> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname === "/v1/me") return json({ person: { id: "usr_1" } });
    if (url.pathname === "/v1/checks") {
      const { checks }: { checks: ReadonlyArray<unknown> } = await request.json();
      return json({ decisions: checks.map(() => ({ status: "allow", missing: [] })) });
    }
    const route = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
    read.push(route);
    if (route === "search") {
      const query = url.searchParams.get("query") ?? "";
      return json({ size: file.length, matches: query === "disk" ? [HIT] : [], truncated: false });
    }
    if (route === "download") {
      const [, from = "", to = ""] =
        /^bytes=(\d*)-(\d*)$/u.exec(request.headers.get("range") ?? "") ?? [];
      const start = from === "" ? Math.max(0, file.length - Number(to)) : Number(from);
      const end = from === "" || to === "" ? file.length : Math.min(file.length, Number(to) + 1);
      return new Response(file.slice(start, end), {
        status: 206,
        headers: { "content-range": `bytes ${start}-${end - 1}/${file.length}` },
      });
    }
    return new Response("small\n", { headers: { etag: '"1"' } });
  });
  return read;
};

const settle = () => act(async () => vi.advanceTimersByTimeAsync(50));

const named = (role: string, name: string) => {
  const found = [...document.querySelectorAll(role)].find(
    (each) => (each.getAttribute("aria-label") ?? each.textContent?.trim()) === name,
  );
  if (found === undefined) throw new Error(`no ${role} named ${name}`);
  return found;
};

const press = async (target: Element) => {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
  await settle();
};

const render = async (path: string, size: number) => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const client = createQueryClient({ retryDelay: 0 });
  client.setQueryData(["me"], { person: { id: "usr_1" } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <FileEditor unit="unt_1" path={path} size={size} onClose={() => {}} onOpen={() => {}} />
      </QueryClientProvider>,
    ),
  );
  await act(async () => {
    await import("../ui/CodeMirrorEditor.tsx");
  });
  for (let round = 0; round < 4; round += 1) await settle();
  return { unmount: () => act(async () => root.unmount()) };
};

const lines = () => [...document.querySelectorAll(".cm-line")].map((line) => line.textContent);

describe("a file too large to edit", () => {
  const file = logOf(9 * Bytes.MiB);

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

  it("opens a log read-only at its end, never reading it whole", async () => {
    const read = serve(file);
    const { unmount } = await render(LOG, file.length);
    expect(document.body.textContent).toContain("Read-only");
    expect(document.querySelector("[role=note]")?.textContent).toContain(
      "Files over 8 MiB are view-only in the browser",
    );
    expect(document.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("false");
    expect(() => named("button", "Save")).toThrow();
    expect(lines().join("\n")).toContain(
      `line ${String(file.length / LINE_BYTES).padStart(7, "0")}`,
    );
    expect(read).not.toContain("content");
    expect(read.every((route) => route === "download")).toBe(true);
    await unmount();
  });

  it("offers what the viewer can do from the file's menu", async () => {
    serve(file);
    const { unmount } = await render(LOG, file.length);
    await press(named("button", "More file actions"));
    expect(
      [...document.querySelectorAll("[role^=menuitem]")].map((each) => each.textContent),
    ).toEqual(["Find in loaded text", "Wrap long lines", "Download", "Replace with upload…"]);
    await unmount();
  });

  it("shows a binary file as a download", async () => {
    serve(new Uint8Array(9 * Bytes.MiB));
    const { unmount } = await render("/data/world/region.mca", 9 * Bytes.MiB);
    expect(document.body.textContent).toContain("Cannot show in browser");
    expect(document.querySelector(".cm-content")).toBeNull();
    await unmount();
  });

  it("searches the whole file on the node and jumps to a match", async () => {
    const read = serve(file);
    const { unmount } = await render(LOG, file.length);
    const box = named("input", "Search the whole file");
    if (!(box instanceof HTMLInputElement)) throw new Error("no search box");
    await typed(box, "disk");
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    for (let round = 0; round < 3; round += 1) await settle();
    expect(read).toContain("search");
    const list = document.querySelector("[aria-label=Matches]");
    expect(list?.textContent).toContain("123,457");
    expect(list?.querySelector("mark")?.textContent).toBe("disk");
    const match = list?.querySelector("button");
    if (!match) throw new Error("no match listed");
    await press(match);
    for (let round = 0; round < 3; round += 1) await settle();
    expect(lines()).toContain(HIT.text);
    expect(document.body.textContent).toContain("1 / 1 match");
    await unmount();
  });

  it("keeps unsaved edits of a file that outgrew the editor in the editor", async () => {
    serve(file);
    sessionDrafts(keptFamily).write(keyOf("usr_1", "unt_1", LOG), {
      base: { file: { kind: "text", text: "old\n", bom: false, eol: "\n" }, version: '"1"' },
      text: "my edits\n",
    });
    const { unmount } = await render(LOG, file.length);
    expect(lines()[0]).toBe("my edits");
    expect(document.body.textContent).toContain("This file changed on disk.");
    expect(document.body.textContent).not.toContain("Read-only");
    expect(named("button", "Save as…")).toBeDefined();
    await unmount();
  });
});
