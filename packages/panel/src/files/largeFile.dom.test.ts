import { describe, expect, it, vi } from "vitest";

import type { ByteSpan, FileRange } from "../api/files.ts";
import type { CodeWindow } from "../ui/codeWindow.ts";
import { LargeFile, MAX_WINDOW_CHARS, PAGE_BYTES } from "./largeFile.ts";

const LINE_HEIGHT = 16;

/** `count` numbered lines, 32 bytes each: line `n` starts at byte `(n - 1) * 32`. */
const logOf = (count: number) =>
  new TextEncoder().encode(
    Array.from(
      { length: count },
      (_, index) => `line ${String(index + 1).padStart(7, "0")} ${"é".repeat(9)}\n`,
    ).join(""),
  );

/** Serves ranges of `file` as the node would; `file` may be swapped to play a rotation. */
const nodeOf = (initial: Uint8Array) => {
  const served: { file: Uint8Array; reads: Array<ByteSpan> } = { file: initial, reads: [] };
  const read = async (span: ByteSpan): Promise<FileRange> => {
    served.reads.push(span);
    const { file } = served;
    if ("last" in span) {
      const start = Math.max(0, file.length - span.last);
      return { bytes: file.subarray(start), start, size: file.length };
    }
    if (span.from >= file.length)
      return { bytes: new Uint8Array(0), start: file.length, size: file.length };
    return { bytes: file.subarray(span.from, span.to), start: span.from, size: file.length };
  };
  return { served, read };
};

/** A window over a plain string, scrolled by hand: what the editor would show. */
const windowOf = () => {
  const shown: {
    doc: string;
    firstLine: number | null;
    selected: { from: number; to: number } | undefined;
    scrollTop: number;
  } = { doc: "", firstLine: 1, selected: undefined, scrollTop: 0 };
  const scroller = document.createElement("div");
  const linesOf = (text: string) => text.split("\n").length - 1;
  Object.defineProperties(scroller, {
    scrollTop: {
      get: () => shown.scrollTop,
      set: (value: number) => {
        shown.scrollTop = value;
      },
    },
    scrollHeight: { get: () => (linesOf(shown.doc) + 1) * LINE_HEIGHT },
    clientHeight: { get: () => 400 },
  });
  const window: CodeWindow = {
    replace: (text, { firstLine, at, select }) => {
      shown.doc = text;
      shown.firstLine = firstLine;
      shown.selected = select;
      shown.scrollTop = linesOf(text.slice(0, at)) * LINE_HEIGHT;
    },
    extend: (side, text, drop, firstLine) => {
      if (side === "start") {
        shown.doc = text + shown.doc.slice(0, shown.doc.length - drop);
        shown.scrollTop += linesOf(text) * LINE_HEIGHT;
      } else {
        shown.scrollTop -= linesOf(shown.doc.slice(0, drop)) * LINE_HEIGHT;
        shown.doc = shown.doc.slice(drop) + text;
      }
      shown.firstLine = firstLine;
    },
    reveal: (side) => {
      shown.scrollTop = side === "start" ? 0 : linesOf(shown.doc) * LINE_HEIGHT;
    },
    top: () => {
      const line = Math.floor(shown.scrollTop / LINE_HEIGHT) + 1;
      const pos =
        shown.doc
          .split("\n")
          .slice(0, line - 1)
          .join("\n").length + (line > 1 ? 1 : 0);
      return { pos, line };
    },
    scroller,
  };
  /** Scrolls to `top` and lets the scroll end there. */
  const scrollTo = (top: number) => {
    shown.scrollTop = top;
    scroller.dispatchEvent(new Event("scrollend"));
  };
  return { shown, window, scrollTo };
};

const opened = async (file: Uint8Array, path: "start" | "end") => {
  const node = nodeOf(file);
  const large = new LargeFile(node.read, file.length, path);
  const view = windowOf();
  await large.sniff();
  large.attach(view.window);
  await vi.waitFor(() => expect(large.getSnapshot().loading).toBe(false));
  return { large, view, node };
};

const firstShown = (doc: string) => doc.slice(0, doc.indexOf("\n"));
const lastShown = (doc: string) => doc.trimEnd().slice(doc.trimEnd().lastIndexOf("\n") + 1);

describe("LargeFile", () => {
  it("opens a log at its end, its line numbers unknown, and its start from line 1", async () => {
    const file = logOf(50_000);
    const end = await opened(file, "end");
    expect(lastShown(end.view.shown.doc)).toMatch(/^line 0050000/u);
    expect(end.view.shown.firstLine).toBeNull();
    expect(end.large.getSnapshot()).toMatchObject({
      phase: "text",
      end: file.length,
      size: file.length,
    });
    expect(end.large.getSnapshot().start).toBeGreaterThan(file.length - PAGE_BYTES);

    const start = await opened(file, "start");
    expect(firstShown(start.view.shown.doc)).toMatch(/^line 0000001/u);
    expect(start.view.shown.firstLine).toBe(1);
    // Pages start and end on whole lines.
    expect(start.view.shown.doc.endsWith("\n")).toBe(true);
    expect(start.large.getSnapshot().end % 32).toBe(0);
  });

  it("reads the page before once scrolling ends near the top, keeping lines numbered", async () => {
    const { large, view } = await opened(logOf(50_000), "start");
    await large.open(3 * PAGE_BYTES, { line: 3 * (PAGE_BYTES / 32) + 1, length: 4 });
    const before = view.shown.firstLine ?? 0;
    expect(firstShown(view.shown.doc)).toBe(
      `line ${String(before).padStart(7, "0")} ${"é".repeat(9)}`,
    );
    const { start } = large.getSnapshot();
    view.scrollTo(0);
    await vi.waitFor(() => expect(large.getSnapshot().start).toBeLessThan(start));
    await vi.waitFor(() => expect(large.getSnapshot().loading).toBe(false));
    const after = view.shown.firstLine ?? 0;
    expect(after).toBeLessThan(before);
    expect(firstShown(view.shown.doc)).toBe(
      `line ${String(after).padStart(7, "0")} ${"é".repeat(9)}`,
    );
    // The view stays on what it showed: the page went above it.
    expect(view.shown.scrollTop).toBeGreaterThan(0);
  });

  it("selects a search match where it landed, its line numbered from the match's", async () => {
    const file = logOf(50_000);
    const { large, view } = await opened(file, "end");
    const line = 31_337;
    const offset = (line - 1) * 32 + 5;
    await large.open(offset, { line, length: 7 });
    const { doc, selected, firstLine } = view.shown;
    expect(selected).toBeDefined();
    expect(doc.slice(selected?.from, selected?.to)).toBe("0031337");
    const before = doc.slice(0, selected?.from).split("\n").length - 1;
    expect((firstLine ?? 0) + before).toBe(line);
  });

  it("keeps the window bounded however far it is read", async () => {
    const { large, view } = await opened(logOf(200_000), "start");
    for (let page = 0; page < 30 && large.getSnapshot().end < large.getSnapshot().size; page += 1) {
      const { end } = large.getSnapshot();
      view.scrollTo(view.window.scroller.scrollHeight - 400);
      await vi.waitFor(() => expect(large.getSnapshot().end).toBeGreaterThan(end));
      await vi.waitFor(() => expect(large.getSnapshot().loading).toBe(false));
    }
    expect(view.shown.doc.length).toBeLessThanOrEqual(MAX_WINDOW_CHARS);
    const { start, end, size } = large.getSnapshot();
    expect(end).toBe(size);
    expect(start).toBeGreaterThan(0);
    // Dropping pages from the start kept the numbers right.
    const first = Number(firstShown(view.shown.doc).slice(5, 12));
    expect(view.shown.firstLine).toBe(first);
    expect(view.shown.doc.length).toBe(
      new TextDecoder().decode(logOf(200_000).subarray(start, end)).length,
    );
  });

  it("shows a file replaced under the window as it is now", async () => {
    const { large, view, node } = await opened(logOf(50_000), "start");
    node.served.file = logOf(2_000);
    view.scrollTo(view.window.scroller.scrollHeight - 400);
    await vi.waitFor(() => expect(large.getSnapshot().size).toBe(2_000 * 32));
    await vi.waitFor(() => expect(large.getSnapshot().end).toBe(2_000 * 32));
  });

  it("tells a binary file by its first bytes, and reads no page of it", async () => {
    const node = nodeOf(new Uint8Array(PAGE_BYTES * 40));
    const large = new LargeFile(node.read, PAGE_BYTES * 40, "start");
    await large.sniff();
    large.attach(windowOf().window);
    expect(large.getSnapshot().phase).toBe("binary");
    expect(node.served.reads).toEqual([{ from: 0, to: 8192 }]);
  });
});
