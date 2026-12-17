import { Bytes } from "@alloco/contract/pure";
import { EditorView } from "@codemirror/view";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { keptFamily, keyOf } from "../api/kept.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { sessionDrafts } from "../drafts/sessionDraft.ts";
import { json, typed } from "../test/dom.ts";
import { Toaster } from "../ui/Toaster.tsx";
import { FileEditor } from "./FileEditor.tsx";

const LOG = "/data/logs/latest.log";
const LINE_BYTES = 32;

/** Numbered lines past the editor's limit, 32 bytes each, one an error. */
const logOf = (bytes: number, eol = "\n") => {
  const lines = Array.from({ length: Math.ceil(bytes / LINE_BYTES) }, (_, index) => {
    const number = String(index + 1).padStart(7, "0");
    const text =
      index + 1 === 123_457 ? `ERROR ${number} disk is full!!` : `line ${number} all is well`;
    return `${text.padEnd(LINE_BYTES - eol.length, ".")}${eol}`;
  });
  return new TextEncoder().encode(lines.join(""));
};

const HIT = {
  line: 123_457,
  offset: 123_456 * LINE_BYTES + 14,
  text: "ERROR 0123457 disk is full!!...",
  from: 14,
  to: 18,
  clippedBefore: false,
  clippedAfter: false,
};

interface Node {
  /** What the node holds at every path; an upload replaces it. */
  file: Uint8Array;
  /** What a search finds, the file's size when it ran with it. */
  hits: ReadonlyArray<typeof HIT>;
  /** The node refuses to read the file whole, as it does past 8 MiB. */
  refused: boolean;
  /** Following an accepted upload fails: whether it landed is unknown. */
  unfollowed: boolean;
  /** Every `Range` asked for, in order. */
  ranges: Array<string>;
}

/** Answers like a node holding `file` at every path, recording the file routes read. */
const serve = (file: Uint8Array, options: Partial<Omit<Node, "file">> = {}) => {
  const read: Array<string> = [];
  const node: Node = {
    file,
    hits: [HIT],
    refused: false,
    unfollowed: false,
    ranges: [],
    ...options,
  };
  vi.stubGlobal("fetch", async (request: Request) => {
    const { file } = node;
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
      const matches = query === "disk" ? node.hits : [];
      return json({ size: file.length, matches, truncated: false });
    }
    if (route === "content" && node.refused) {
      return json(
        {
          type: "https://alloco.dev/problems/validation",
          status: 422,
          title: "Invalid",
          code: "path_refused",
          detail: "The file is larger than 8 MiB.",
        },
        422,
      );
    }
    if (route === "uploads") return json({ id: "upl_1", offset: 0, chunkBytes: 32 * Bytes.MiB });
    if (route === "chunks") {
      node.file = new Uint8Array(await request.arrayBuffer());
      return new Response(null, { status: 204 });
    }
    if (route === "complete") return json({ operationId: "op_1" });
    if (route === "op_1") {
      if (node.unfollowed) return json({ title: "Forbidden", status: 403 }, 403);
      return json({
        operation: { id: "op_1", state: "done", finishedAt: "2026-12-16T00:00:00.000Z" },
      });
    }
    if (route === "download") {
      node.ranges.push(request.headers.get("range") ?? "");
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
  return Object.assign(read, { node });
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

/** Mounted as the panel is, in StrictMode: effects run, are cleaned up, and run again. */
const render = async (path: string, size: number) => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const client = createQueryClient({ retryDelay: 0 });
  client.setQueryData(["me"], { person: { id: "usr_1" } });
  await act(async () =>
    root.render(
      <StrictMode>
        <QueryClientProvider client={client}>
          <FileEditor unit="unt_1" path={path} size={size} onClose={() => {}} onOpen={() => {}} />
          <Toaster />
        </QueryClientProvider>
      </StrictMode>,
    ),
  );
  await act(async () => {
    await import("../ui/CodeMirrorEditor.tsx");
  });
  for (let round = 0; round < 4; round += 1) await settle();
  return { unmount: () => act(async () => root.unmount()) };
};

const lines = () => [...document.querySelectorAll(".cm-line")].map((line) => line.textContent);

const editor = () => {
  const dom = document.querySelector<HTMLElement>(".cm-editor");
  const view = dom === null ? null : EditorView.findFromDOM(dom);
  if (view === null) throw new Error("no editor");
  return view;
};

const selected = () => {
  const { state } = editor();
  return state.sliceDoc(state.selection.main.from, state.selection.main.to);
};

/** The numbers of the lines the editor holds, each whole, none twice, none left out. */
const numbersOf = (doc: string, width = LINE_BYTES - 1) => {
  const shown = doc.split("\n").filter((line) => line !== "");
  const numbers = shown.map((line) => {
    expect(line).toHaveLength(width);
    return Number(/^(?:line|ERROR) (\d{7}) /u.exec(line)?.[1]);
  });
  expect(numbers).toEqual(numbers.map((_, index) => (numbers[0] ?? 0) + index));
  return numbers;
};

const searchFor = async (text: string) => {
  const box = named("input", "Search the whole file");
  if (!(box instanceof HTMLInputElement)) throw new Error("no search box");
  await typed(box, text);
  await act(async () => {
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  for (let round = 0; round < 3; round += 1) await settle();
};

/**
 * Lets scrolling end at the editor's top, a screen tall, until one page more is in: then the
 * screen is out of sight, so nothing reads on (jsdom lays nothing out, so the top never moves).
 */
const scrolledToTop = async () => {
  const scroller = document.querySelector<HTMLElement>(".cm-scroller");
  if (scroller === null) throw new Error("no scroller");
  let tall = true;
  Object.defineProperty(scroller, "clientHeight", {
    configurable: true,
    get: () => (tall ? 400 : 0),
  });
  // Far from the bottom, whatever the window holds.
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1e9 });
  const first = editor().state.doc.line(1).text;
  scroller.scrollTop = 0;
  await act(async () => {
    scroller.dispatchEvent(new Event("scrollend"));
  });
  for (let round = 0; round < 6 && editor().state.doc.line(1).text === first; round += 1) {
    await settle();
  }
  tall = false;
  for (let round = 0; round < 3; round += 1) await settle();
};

/** Picks `file` to replace the one open, and confirms. */
const replaceWith = async (file: File) => {
  const picker = document.querySelector("input[type=file]");
  if (picker === null) throw new Error("no file picker");
  Object.defineProperty(picker, "files", { configurable: true, value: [file] });
  await act(async () => {
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
  await press(named("button", "Replace"));
  for (let round = 0; round < 6; round += 1) await settle();
};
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
    ).toEqual(["Find in loaded text", "Download", "Replace with upload…"]);
    expect(named("button", "Wrap long lines").getAttribute("aria-pressed")).toBe("false");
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
    await searchFor("disk");
    expect(read).toContain("search");
    const list = document.querySelector("[aria-label=Matches]");
    expect(list?.textContent).toContain("123,457");
    expect(list?.querySelector("mark")?.textContent).toBe("disk");
    const match = list?.querySelector("button");
    if (!match) throw new Error("no match listed");
    await press(match);
    for (let round = 0; round < 3; round += 1) await settle();
    expect(lines()).toContain(HIT.text);
    expect(selected()).toBe("disk");
    expect(document.body.textContent).toContain("1 / 1 match");
    await unmount();
  });

  it("opens a CRLF log at its end, jumps to a match and pages back, as the editor holds it", async () => {
    const crlf = logOf(10 * Bytes.MiB, "\r\n");
    serve(crlf, { hits: [{ ...HIT, text: "ERROR 0123457 disk is full!..." }] });
    const { unmount } = await render(LOG, crlf.length);
    const last = crlf.length / LINE_BYTES;
    expect(numbersOf(editor().state.doc.toString(), 30).at(-1)).toBe(last);
    await searchFor("disk");
    const match = document.querySelector("[aria-label=Matches] button");
    if (!match) throw new Error("no match listed");
    await press(match);
    for (let round = 0; round < 3; round += 1) await settle();
    expect(selected()).toBe("disk");
    const before = numbersOf(editor().state.doc.toString(), 30);
    await scrolledToTop();
    const after = numbersOf(editor().state.doc.toString(), 30);
    expect(after[0]).toBeLessThan(before[0] ?? 0);
    expect(after.at(-1)).toBe(before.at(-1));
    expect(selected()).toBe("disk");
    await unmount();
  });

  it("reads on before a long line whose only newline ends a page, never the same page twice", async () => {
    const tail = logOf(64 * LINE_BYTES);
    const long = new TextEncoder().encode(`${"x".repeat(9 * Bytes.MiB)}\n`);
    const joined = new Uint8Array(long.length + tail.length);
    joined.set(long);
    joined.set(tail, long.length);
    const read = serve(joined);
    const { unmount } = await render(LOG, joined.length);
    expect(numbersOf(editor().state.doc.toString())).toHaveLength(64);
    const opened = read.node.ranges.length;
    await scrolledToTop();
    expect(editor().state.doc.line(1).text).toMatch(/^x+$/u);
    // Every read moved the window on: none asked for the same bytes as the one before.
    const ranges = read.node.ranges.slice(opened);
    expect(ranges.length).toBeGreaterThan(0);
    expect(ranges.filter((range, index) => range === ranges[index - 1])).toEqual([]);
    await unmount();
  });

  it("jumps to a match a growing log wrote after it was listed", async () => {
    const grown = logOf(12 * Bytes.MiB);
    const line = grown.length / LINE_BYTES - 10;
    const hit = {
      ...HIT,
      line,
      offset: (line - 1) * LINE_BYTES + 5,
      text: `line ${String(line).padStart(7, "0")} all is well.....`,
      from: 5,
      to: 12,
    };
    const read = serve(file, { hits: [hit] });
    const { unmount } = await render(LOG, file.length);
    read.node.file = grown;
    await searchFor("disk");
    const match = document.querySelector("[aria-label=Matches] button");
    if (!match) throw new Error("no match listed");
    await press(match);
    for (let round = 0; round < 3; round += 1) await settle();
    expect(selected()).toBe(String(line).padStart(7, "0"));
    await unmount();
  });

  it("tells text from binary again once an upload replaced the file", async () => {
    const read = serve(file);
    const { unmount } = await render(LOG, file.length);
    await replaceWith(new File([new Uint8Array(9 * Bytes.MiB)], "region.mca"));
    expect(read).toContain("complete");
    expect(document.body.textContent).toContain("Cannot show in browser");
    expect(document.querySelector(".cm-content")).toBeNull();
    await unmount();
  });

  it("reads the file as it is now when an upload may or may not have landed", async () => {
    const read = serve(file, { unfollowed: true });
    const { unmount } = await render(LOG, file.length);
    const replacement = logOf(10 * Bytes.MiB);
    replacement.set(new TextEncoder().encode("replaced"), replacement.length - LINE_BYTES);
    await replaceWith(new File([replacement], "latest.log"));
    expect(document.body.textContent).toContain("Could not confirm latest.log was replaced");
    expect(lines().join("\n")).toContain("replaced");
    expect(read.node.file.length).toBe(replacement.length);
    await unmount();
  });

  it("refreshes repeated queries after switching and clears search results after an uncertain upload", async () => {
    const read = serve(file, { unfollowed: true, hits: [HIT] });
    const { unmount } = await render(LOG, file.length);
    await searchFor("disk");
    await searchFor("other");
    await searchFor("disk");
    expect(read.filter((entry) => entry === "search")).toHaveLength(3);
    expect(document.querySelector("[aria-label=Matches] button")).not.toBeNull();

    const replacement = logOf(10 * Bytes.MiB);
    await replaceWith(new File([replacement], "latest.log"));
    expect(document.querySelector("[aria-label=Matches] button")).toBeNull();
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

  it("keeps unsaved edits of a file listed small that has since outgrown the editor", async () => {
    serve(file, { refused: true });
    sessionDrafts(keptFamily).write(keyOf("usr_1", "unt_1", LOG), {
      base: { file: { kind: "text", text: "old\n", bom: false, eol: "\n" }, version: '"1"' },
      text: "my edits\n",
    });
    const { unmount } = await render(LOG, 1000);
    expect(lines()[0]).toBe("my edits");
    expect(document.body.textContent).not.toContain("Read-only");
    expect(named("button", "Save as…")).toBeDefined();
    await unmount();
  });
});
