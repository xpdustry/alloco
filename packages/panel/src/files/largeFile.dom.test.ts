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

const encoder = new TextEncoder();

/** Serves ranges of `file` as the node would; `file` may be swapped to play a rotation. */
const nodeOf = (initial: Uint8Array) => {
  const served: {
    file: Uint8Array;
    reads: Array<ByteSpan>;
    /** Set: reads wait for it to resolve. */
    gate: Promise<void> | null;
    /** Each read, settled once it answered. */
    answered: Array<Promise<unknown>>;
  } = { file: initial, reads: [], gate: null, answered: [] };
  const answer = async (span: ByteSpan): Promise<FileRange> => {
    await served.gate;
    const { file } = served;
    if ("last" in span) {
      const start = Math.max(0, file.length - span.last);
      return { bytes: file.subarray(start), start, size: file.length };
    }
    if (span.from >= file.length)
      return { bytes: new Uint8Array(0), start: file.length, size: file.length };
    return { bytes: file.subarray(span.from, span.to), start: span.from, size: file.length };
  };
  const read = (span: ByteSpan) => {
    served.reads.push(span);
    const answered = answer(span);
    served.answered.push(answered);
    return answered;
  };
  return { served, read };
};

/**
 * A window over a plain string, scrolled by hand: what the editor would show. Like CodeMirror, it
 * holds line breaks as `\n`, and refuses a selection or a drop past its text.
 */
const windowOf = () => {
  const shown: {
    doc: string;
    firstLine: number | null;
    selected: { from: number; to: number } | undefined;
    scrollTop: number;
  } = { doc: "", firstLine: 1, selected: undefined, scrollTop: 0 };
  const scroller = document.createElement("div");
  const linesOf = (text: string) => text.split("\n").length - 1;
  const normal = (text: string) => text.replaceAll(/\r\n?/gu, "\n");
  Object.defineProperties(scroller, {
    scrollTop: {
      get: () => shown.scrollTop,
      set: (value: number) => {
        shown.scrollTop = value;
      },
    },
    scrollHeight: { get: () => (linesOf(shown.doc) + 1) * LINE_HEIGHT, configurable: true },
    clientHeight: { get: () => 400, configurable: true },
  });
  const window: CodeWindow = {
    replace: (raw, { firstLine, at, select }) => {
      const text = normal(raw);
      if (at > text.length || (select !== undefined && select.to > text.length)) {
        throw new RangeError("Selection points outside of document");
      }
      shown.doc = text;
      shown.firstLine = firstLine;
      shown.selected = select;
      shown.scrollTop = linesOf(text.slice(0, at)) * LINE_HEIGHT;
    },
    extend: (side, raw, drop, firstLine) => {
      const text = normal(raw);
      if (drop > shown.doc.length) throw new RangeError("Dropped past the document");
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

/** `count` numbered CRLF lines, 32 bytes each. */
const crlfLogOf = (count: number) =>
  encoder.encode(
    Array.from(
      { length: count },
      (_, index) => `line ${String(index + 1).padStart(7, "0")} ${"é".repeat(8)}.\r\n`,
    ).join(""),
  );

/** What the editor holds of `file`'s bytes `start` to `end`. */
const textOf = (file: Uint8Array, start: number, end: number) =>
  new TextDecoder().decode(file.subarray(start, end)).replaceAll("\r\n", "\n");

const join = (...parts: ReadonlyArray<Uint8Array | string>) => {
  const bytes = parts.map((part) => (typeof part === "string" ? encoder.encode(part) : part));
  const joined = new Uint8Array(bytes.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of bytes) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
};

/** Reads asked for twice in a row: a window that read without moving on. */
const repeatedOf = (reads: ReadonlyArray<ByteSpan>) =>
  reads.filter(
    (span, index) => index > 0 && JSON.stringify(span) === JSON.stringify(reads[index - 1]),
  );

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

  it("measures a CRLF log as the editor holds it, opening, jumping and paging", async () => {
    const file = crlfLogOf(200_000);
    const end = await opened(file, "end");
    expect(lastShown(end.view.shown.doc)).toBe(`line 0200000 ${"é".repeat(8)}.`);
    expect(end.view.shown.doc).not.toContain("\r");

    const line = 123_457;
    await end.large.open((line - 1) * 32 + 5, { line, length: 7 });
    const { doc, selected, firstLine } = end.view.shown;
    expect(doc.slice(selected?.from, selected?.to)).toBe("0123457");
    expect((firstLine ?? 0) + doc.slice(0, selected?.from).split("\n").length - 1).toBe(line);

    // Paged on past the window's bound, it drops what the editor holds, not what the file does.
    const { large, view } = end;
    for (let page = 0; page < 24 && large.getSnapshot().start > 0; page += 1) {
      const { start } = large.getSnapshot();
      view.scrollTo(0);
      await vi.waitFor(() => expect(large.getSnapshot().start).toBeLessThan(start));
      await vi.waitFor(() => expect(large.getSnapshot().loading).toBe(false));
    }
    const { start, end: last } = large.getSnapshot();
    expect(last).toBeLessThan(file.length);
    expect(view.shown.doc).toBe(textOf(file, start, last));
    expect(view.shown.firstLine).toBe(Number(firstShown(view.shown.doc).slice(5, 12)));
  });

  it("reads on before a long line whose only newline ends the page", async () => {
    const tail = logOf(100);
    const file = join("x".repeat(3 * PAGE_BYTES), "\n", tail);
    const { large, view, node } = await opened(file, "end");
    expect(large.getSnapshot().start).toBe(3 * PAGE_BYTES + 1);
    const reads = node.served.reads.length;
    view.scrollTo(0);
    // Each page before goes on to the file's start, and none is read twice.
    await vi.waitFor(() => expect(large.getSnapshot().start).toBe(0));
    await vi.waitFor(() => expect(large.getSnapshot().loading).toBe(false));
    expect(view.shown.doc).toBe(textOf(file, 0, file.length));
    expect(repeatedOf(node.served.reads.slice(reads))).toEqual([]);
    expect(view.shown.firstLine).toBe(1);
  });

  it("keeps a match past a page's last newline in the window it jumps to", async () => {
    const head = logOf(20_000);
    const file = join(head, "y".repeat(1000), "NEEDLE", "y".repeat(PAGE_BYTES), "\n", logOf(100));
    const { large, view } = await opened(file, "start");
    await large.open(head.length + 1000, { line: 20_001, length: 6 });
    const { doc, selected, firstLine } = view.shown;
    expect(doc.slice(selected?.from, selected?.to)).toBe("NEEDLE");
    expect((firstLine ?? 0) + doc.slice(0, selected?.from).split("\n").length - 1).toBe(20_001);
  });

  it("shows its page again in an editor mounted anew, as StrictMode does", async () => {
    const file = logOf(50_000);
    const node = nodeOf(file);
    const large = new LargeFile(node.read, file.length, "end");
    await large.sniff();
    // Mounted, unmounted before its first page landed, mounted again.
    large.attach(windowOf().window);
    large.attach(null);
    const again = windowOf();
    large.attach(again.window);
    await vi.waitFor(() => expect(lastShown(again.shown.doc)).toMatch(/^line 0050000/u));
    // Mounted anew once shown: the new editor shows it too.
    const third = windowOf();
    large.attach(third.window);
    await vi.waitFor(() => expect(third.shown.doc).not.toBe(""));
    expect(large.getSnapshot().loading).toBe(false);
  });

  it("goes to the edge asked for last, a jump under way or not", async () => {
    const file = logOf(50_000);
    const { large, view, node } = await opened(file, "start");
    let release = () => {};
    node.served.gate = new Promise((resolve) => {
      release = resolve;
    });
    large.edge("end");
    await vi.waitFor(() => expect(large.getSnapshot().loading).toBe(true));
    large.edge("start");
    expect(large.getSnapshot().loading).toBe(false);
    node.served.gate = null;
    release();
    // The read for the end answers; what it would show is dropped in the turns after.
    await Promise.all(node.served.answered);
    for (let turn = 0; turn < 3; turn += 1) await Promise.resolve();
    expect(firstShown(view.shown.doc)).toMatch(/^line 0000001/u);
    expect(view.shown.scrollTop).toBe(0);
    expect(large.getSnapshot()).toMatchObject({ start: 0, loading: false });
  });

  it("jumps to a match a growing log wrote past the size the window knew", async () => {
    const before = logOf(50_000);
    const { large, view, node } = await opened(before, "start");
    node.served.file = logOf(80_000);
    const line = 79_000;
    await large.open((line - 1) * 32 + 5, { line, length: 7, size: node.served.file.length });
    const { doc, selected } = view.shown;
    expect(doc.slice(selected?.from, selected?.to)).toBe("0079000");
    expect(large.getSnapshot().size).toBe(node.served.file.length);
  });

  it("stops extending a single-line file once the window is full instead of ping-ponging edges", async () => {
    const file = new Uint8Array(10 * 1024 * 1024).fill(0x61); // 10 MiB of "a" on one line
    const { large, view, node } = await opened(file, "start");
    // Unwrapped single line: scrollHeight fits in clientHeight so both edges are near the viewport.
    Object.defineProperty(view.window.scroller, "scrollHeight", { value: 24, configurable: true });
    Object.defineProperty(view.window.scroller, "clientHeight", { value: 600, configurable: true });
    view.scrollTo(0);
    // Let animation frames settle past window fill; reads must terminate cleanly.
    for (let frame = 0; frame < 40; frame += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await vi.waitFor(() => expect(large.getSnapshot().loading).toBe(false));
    }
    const after = node.served.reads.length;
    for (let frame = 0; frame < 10; frame += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    expect(node.served.reads.length).toBe(after);
    expect(after).toBeLessThan(25);
  });

  it("drops an obsolete delayed text sniff after reload observes a binary replacement", async () => {
    const text = logOf(50_000);
    const binary = new Uint8Array(9 * 1024 * 1024); // starts with NUL
    const node = nodeOf(text);
    let releaseOld = () => {};
    node.served.gate = new Promise((resolve) => {
      releaseOld = resolve;
    });
    const large = new LargeFile(node.read, text.length, "start");
    const firstSniff = large.sniff();
    node.served.file = binary;
    node.served.gate = null;
    await large.reload(binary.length);
    expect(large.getSnapshot().phase).toBe("binary");
    releaseOld();
    await firstSniff;
    expect(large.getSnapshot().phase).toBe("binary");
  });

  it("never produces negative gutter line numbers on files with bare CR characters", async () => {
    const chunk = "abc\r".repeat(150_000);
    const file = encoder.encode(`${chunk}HIT`);
    const { large, view } = await opened(file, "start");
    await large.open(chunk.length, { line: 1, length: 3, size: file.length });
    expect(view.shown.firstLine).toBeNull();
    expect(large.getSnapshot().topLine).toBeNull();
  });
});
