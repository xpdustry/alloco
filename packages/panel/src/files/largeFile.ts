/**
 * A window onto a file too large to edit, paged through a read-only editor with `Range` reads.
 *
 * - Pages are byte ranges of the file, contiguous, each starting on a line (or, inside one long
 *   line, on a character), so the window's place in the file is known exactly whatever the text
 *   decodes to.
 * - The window holds at most {@link MAX_WINDOW_CHARS}; reading on drops pages from the far side.
 * - New pages load once scrolling settles near an edge (`scrollend`, or the wheel pausing against
 *   a hard edge), never on every `scroll`: a fling's animation aims at a fixed offset, and would
 *   chase each page put above it all the way to the file's start.
 */
import { Bytes } from "@alloco/contract/pure";

import type { ByteSpan, FileRange } from "../api/files.ts";
import type { CodeWindow } from "../ui/codeWindow.ts";

export const PAGE_BYTES = 256 * Bytes.KiB;
/** Characters the editor holds at most: scrolling stays smooth well past this. */
export const MAX_WINDOW_CHARS = 4 * Bytes.MiB;
/** Bytes read at the file's start to tell text from binary, as `grep` does: by a NUL. */
const SNIFF_BYTES = 8 * Bytes.KiB;
/** Screens from an end of the window at which the next page loads. */
const EDGE_SCREENS = 3;
/** The wheel paused this long: Chrome's own scroll animation is over. */
const WHEEL_PAUSE_MS = 150;
/** Without `scrollend` (Safari), scrolling counts as settled after this long without a scroll. */
const SCROLL_PAUSE_MS = 150;

const NEWLINE = 0x0a;
// An SGR or other CSI escape: logs written by colouring loggers. Shown as plain text.
// oxlint-disable-next-line no-control-regex -- matches terminal escapes on purpose.
const ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]/gu;
const decoder = new TextDecoder();

/** Text as the window shows it: invalid UTF-8 as U+FFFD, terminal colours left out. */
export const decode = (bytes: Uint8Array) => decoder.decode(bytes).replaceAll(ESCAPES, "");

export const looksBinary = (bytes: Uint8Array) => bytes.subarray(0, SNIFF_BYTES).includes(0);

const isContinuation = (byte: number | undefined) => byte !== undefined && (byte & 0xc0) === 0x80;

/** The first index at or after `at` that starts a character. */
export const charStart = (bytes: Uint8Array, at: number) => {
  let index = at;
  while (index < bytes.length && isContinuation(bytes[index])) index += 1;
  return index;
};

/** Where `bytes` end, less a character their last bytes only begin. */
export const wholeCharsEnd = (bytes: Uint8Array) => {
  let start = bytes.length - 1;
  while (start > 0 && isContinuation(bytes[start])) start -= 1;
  const lead = bytes[start] ?? 0;
  const length = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return start < 0 || bytes.length - start >= length ? bytes.length : start;
};

/**
 * Where a page read from inside the file starts: after its first newline before `before`, so it
 * opens on a whole line, or on a character when the line goes on past `before`.
 */
export const headCut = (bytes: Uint8Array, before = bytes.length) => {
  const newline = bytes.indexOf(NEWLINE);
  return newline !== -1 && newline < before ? newline + 1 : charStart(bytes, 0);
};

/** Where a page's whole lines end: after its last newline, or at a character in one long line. */
export const tailCut = (bytes: Uint8Array) => {
  const newline = bytes.lastIndexOf(NEWLINE);
  if (newline !== -1) return newline + 1;
  const end = wholeCharsEnd(bytes);
  return end === 0 ? bytes.length : end;
};

export const countLines = (text: string) => {
  let count = 0;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) count += 1;
  return count;
};

/** The page to read to show byte `target`: centred on it, within the file. */
export const pageAround = (target: number, size: number) => {
  const from = Math.max(0, Math.min(target - PAGE_BYTES / 2, size - PAGE_BYTES));
  return { from, to: Math.min(size, from + PAGE_BYTES) };
};

interface Page {
  readonly start: number;
  readonly end: number;
  readonly chars: number;
  readonly lines: number;
}

/** Which pages to drop from one side so the rest hold at most {@link MAX_WINDOW_CHARS}. */
export const overflowOf = (pages: ReadonlyArray<Page>, side: "start" | "end") => {
  let total = pages.reduce((sum, page) => sum + page.chars, 0);
  let count = 0;
  let chars = 0;
  let lines = 0;
  const order = side === "start" ? pages : pages.toReversed();
  for (const page of order) {
    if (total <= MAX_WINDOW_CHARS || count === pages.length - 1) break;
    total -= page.chars;
    count += 1;
    chars += page.chars;
    lines += page.lines;
  }
  return { count, chars, lines };
};

/** Where the reader is: the window's byte range, and the line at the top of the view. */
export interface WindowState {
  readonly phase: "sniffing" | "binary" | "text";
  readonly size: number;
  readonly start: number;
  readonly end: number;
  /** About where the top of the view is in the file, in bytes. */
  readonly top: number;
  /** The file's line at the top of the view, when the window knows where its lines start. */
  readonly topLine: number | null;
  readonly loading: boolean;
  /** The last read that failed, until one succeeds. */
  readonly error: unknown;
}

/** What to select once a jump lands: a search match, `length` characters long. */
interface Hit {
  readonly line: number;
  readonly length: number;
}

export type Reader = (span: ByteSpan, signal: AbortSignal) => Promise<FileRange>;

export class LargeFile {
  #state: WindowState;
  readonly #read: Reader;
  readonly #listeners = new Set<() => void>();
  #window: CodeWindow | null = null;
  #pages: Page[] = [];
  /** The file's line number of the window's first line; `null` until known. */
  #firstLine: number | null = null;
  /** Bumped by every jump: a page read for an older window is dropped. */
  #generation = 0;
  #reading: AbortController | null = null;
  #wheeled = 0;
  #settling: ReturnType<typeof setTimeout> | undefined;
  #framed = 0;
  #detach: (() => void) | null = null;
  #pending: "start" | "end" | null;

  constructor(read: Reader, size: number, opening: "start" | "end") {
    this.#read = read;
    this.#pending = opening;
    this.#state = {
      phase: "sniffing",
      size,
      start: 0,
      end: 0,
      top: 0,
      topLine: null,
      loading: true,
      error: null,
    };
  }

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  readonly getSnapshot = () => this.#state;

  #set(next: Partial<WindowState>) {
    this.#state = { ...this.#state, ...next };
    for (const listener of this.#listeners) listener();
  }

  /** Reads the file's first bytes: binary files are never shown as text. */
  readonly sniff = async () => {
    try {
      const head = await this.#read({ from: 0, to: SNIFF_BYTES }, new AbortController().signal);
      this.#set({
        phase: looksBinary(head.bytes) ? "binary" : "text",
        size: head.size,
        loading: false,
        error: null,
      });
      if (this.#window !== null) this.#start();
    } catch (error) {
      this.#set({ loading: false, error });
    }
  };

  /** The editor to show the window in, once it is mounted; `null` once it is gone. */
  readonly attach = (window: CodeWindow | null) => {
    this.#detach?.();
    this.#detach = null;
    this.#window = window;
    if (window === null) {
      this.#reading?.abort();
      clearTimeout(this.#settling);
      cancelAnimationFrame(this.#framed);
      return;
    }
    this.#detach = this.#listen(window.scroller);
    if (this.#state.phase === "text") this.#start();
  };

  #start() {
    const opening = this.#pending;
    if (opening === null) return;
    this.#pending = null;
    void this.open(opening);
  }

  #listen(scroller: HTMLElement) {
    const settled = () => this.#settle();
    const scrolled = () => {
      cancelAnimationFrame(this.#framed);
      this.#framed = requestAnimationFrame(() => this.#track());
      if (!("onscrollend" in globalThis)) {
        clearTimeout(this.#settling);
        this.#settling = setTimeout(settled, SCROLL_PAUSE_MS);
      }
    };
    const wheeled = (event: WheelEvent) => {
      this.#wheeled = performance.now();
      // Against a hard edge the wheel scrolls nothing, so no scroll ever ends.
      const below = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      if ((scroller.scrollTop <= 0 && event.deltaY < 0) || (below <= 1 && event.deltaY > 0)) {
        clearTimeout(this.#settling);
        this.#settling = setTimeout(settled, WHEEL_PAUSE_MS);
      }
    };
    scroller.addEventListener("scroll", scrolled, { passive: true });
    scroller.addEventListener("scrollend", settled);
    scroller.addEventListener("wheel", wheeled, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", scrolled);
      scroller.removeEventListener("scrollend", settled);
      scroller.removeEventListener("wheel", wheeled);
    };
  }

  /** Where the top of the view is, in bytes and lines, for the position bar. */
  #track() {
    const window = this.#window;
    if (window === null) return;
    const { pos, line } = window.top();
    let before = 0;
    let top = this.#state.start;
    for (const page of this.#pages) {
      if (pos < before + page.chars || page === this.#pages.at(-1)) {
        const into = page.chars === 0 ? 0 : Math.min(1, (pos - before) / page.chars);
        top = page.start + Math.round(into * (page.end - page.start));
        break;
      }
      before += page.chars;
    }
    const topLine = this.#firstLine === null ? null : this.#firstLine + line - 1;
    if (top !== this.#state.top || topLine !== this.#state.topLine) this.#set({ top, topLine });
  }

  /** Loads the next page once scrolling has settled near an end of the window. */
  #settle() {
    const window = this.#window;
    if (window === null || this.#state.loading) return;
    // Chrome's wheel animation keeps its own target while wheel events come: wait for a pause.
    const sinceWheel = performance.now() - this.#wheeled;
    if (sinceWheel < WHEEL_PAUSE_MS) {
      clearTimeout(this.#settling);
      this.#settling = setTimeout(() => this.#settle(), WHEEL_PAUSE_MS - sinceWheel);
      return;
    }
    const { scrollTop, scrollHeight, clientHeight } = window.scroller;
    const edge = clientHeight * EDGE_SCREENS;
    const { start, end, size } = this.#state;
    if (scrollTop < edge && start > 0) void this.#extend("start");
    else if (scrollHeight - scrollTop - clientHeight < edge && end < size) void this.#extend("end");
  }

  /**
   * Runs one read at a time, dropping the one before. `readOn`: once it lands, look whether the
   * view is still near an edge. Never after a jump: its scroll lands a frame or two later, and a
   * page put above the view meanwhile would pin it where it was.
   */
  async #load<A>(task: (signal: AbortSignal, generation: number) => Promise<A>, readOn: boolean) {
    this.#reading?.abort();
    const reading = new AbortController();
    this.#reading = reading;
    this.#set({ loading: true });
    try {
      await task(reading.signal, this.#generation);
      this.#set({ loading: false, error: null });
      // Still near an edge, with a short page or a tall screen: read on.
      if (readOn) requestAnimationFrame(() => this.#settle());
    } catch (error) {
      if (reading.signal.aborted) return;
      this.#set({ loading: false, error });
    } finally {
      if (this.#reading === reading) this.#reading = null;
    }
  }

  /**
   * Shows the file's start, end, or the page around byte `target`; a `hit` there, a search
   * match, is selected, and tells the line numbers.
   */
  readonly open = (target: number | "start" | "end", hit?: Hit) => {
    this.#generation += 1;
    return this.#load(async (signal) => {
      const at = target === "start" ? 0 : target;
      const read = await this.#read(
        at === "end" ? { last: PAGE_BYTES } : pageAround(at, this.#state.size),
        signal,
      );
      const window = this.#window;
      if (window === null || signal.aborted) return;
      const { bytes, start, size } = read;
      const into = at === "end" ? bytes.length : Math.max(0, Math.min(at - start, bytes.length));
      const head = start === 0 ? 0 : headCut(bytes, into);
      const atEof = start + bytes.length >= size;
      const cut = atEof ? bytes.length : Math.max(head, tailCut(bytes));
      const text = decode(bytes.subarray(head, cut));
      const caret =
        at === "end"
          ? text.length
          : decode(bytes.subarray(head, head + Math.max(0, into - head))).length;
      const linesBefore = countLines(text.slice(0, caret));
      this.#firstLine = start + head === 0 ? 1 : hit === undefined ? null : hit.line - linesBefore;
      this.#pages = [
        { start: start + head, end: start + cut, chars: text.length, lines: countLines(text) },
      ];
      window.replace(text, {
        firstLine: this.#firstLine,
        at: caret,
        y: at === "end" ? "end" : at === 0 ? "start" : "center",
        select: hit === undefined ? undefined : { from: caret, to: caret + hit.length },
      });
      this.#set({ size, start: start + head, end: start + cut });
      this.#track();
    }, false);
  };

  /** Goes to the file's start or end: in the window when it holds it, else read anew. */
  readonly edge = (side: "start" | "end") => {
    const holds = side === "start" ? this.#state.start === 0 : this.#state.end >= this.#state.size;
    if (holds && this.#window !== null && this.#pages.length > 0) this.#window.reveal(side);
    else void this.open(side);
  };

  #extend(side: "start" | "end") {
    return this.#load(async (signal, generation) => {
      const { start, end } = this.#state;
      const span =
        side === "start"
          ? { from: Math.max(0, start - PAGE_BYTES), to: start }
          : { from: end, to: end + PAGE_BYTES };
      const read = await this.#read(span, signal);
      const window = this.#window;
      if (window === null || signal.aborted || generation !== this.#generation) return;
      const expected = Math.min(span.to, read.size) - span.from;
      if (read.start !== span.from || read.bytes.length !== expected) {
        // The file shrank or was replaced under the window: show it as it is now.
        this.#set({ size: read.size });
        void this.open(Math.min(this.#state.top, read.size));
        return;
      }
      const { bytes } = read;
      if (side === "start") {
        const head = span.from === 0 ? 0 : headCut(bytes);
        const text = decode(bytes.subarray(head));
        const page = {
          start: span.from + head,
          end: start,
          chars: text.length,
          lines: countLines(text),
        };
        const dropped = overflowOf([page, ...this.#pages], "end");
        this.#pages = [page, ...this.#pages].slice(0, this.#pages.length + 1 - dropped.count);
        this.#firstLine =
          page.start === 0 ? 1 : this.#firstLine === null ? null : this.#firstLine - page.lines;
        window.extend("start", text, dropped.chars, this.#firstLine);
      } else {
        const atEof = span.from + bytes.length >= read.size;
        const cut = atEof ? bytes.length : tailCut(bytes);
        const text = decode(bytes.subarray(0, cut));
        const page = { start: end, end: end + cut, chars: text.length, lines: countLines(text) };
        const dropped = overflowOf([...this.#pages, page], "start");
        this.#pages = [...this.#pages, page].slice(dropped.count);
        if (this.#firstLine !== null) this.#firstLine += dropped.lines;
        window.extend("end", text, dropped.chars, this.#firstLine);
      }
      const first = this.#pages[0];
      const last = this.#pages.at(-1);
      this.#set({ size: read.size, start: first?.start ?? 0, end: last?.end ?? 0 });
      this.#track();
    }, true);
  }

  readonly dispose = () => this.attach(null);
}
