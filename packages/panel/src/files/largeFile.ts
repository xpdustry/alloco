/**
 * A window onto a file too large to edit, paged through a read-only editor with `Range` reads.
 *
 * - Pages are byte ranges of the file, contiguous, each starting on a line (or, inside one long
 *   line, on a character), so the window's place in the file is known exactly whatever the text
 *   decodes to. Every read moves the window on by at least a character.
 * - Text is measured as the editor holds it: line breaks as `\n`, so CRLF logs count alike.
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
const RETURN = 0x0d;
/** Continuation bytes a UTF-8 character has at most: past them, bytes are not UTF-8. */
const MAX_CONTINUATION = 3;
// An SGR or other CSI escape: logs written by colouring loggers. Shown as plain text.
// oxlint-disable-next-line no-control-regex -- matches terminal escapes on purpose.
const ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]/gu;
const decoder = new TextDecoder();

/**
 * Text as the window shows it: invalid UTF-8 as U+FFFD, terminal colours left out, and each line
 * break (`\r\n`, `\r`) as the `\n` the editor turns it into, so lengths here are the editor's.
 */
export const decode = (bytes: Uint8Array) =>
  decoder.decode(bytes).replaceAll(ESCAPES, "").replaceAll(/\r\n?/gu, "\n");

/** Whether `bytes` hold a bare CR (not followed by LF), which CodeMirror splits but LF-counting search does not. */
const hasBareCr = (bytes: Uint8Array) => {
  for (let index = bytes.indexOf(RETURN); index !== -1; index = bytes.indexOf(RETURN, index + 1)) {
    if (bytes[index + 1] !== NEWLINE) return true;
  }
  return false;
};

export const looksBinary = (bytes: Uint8Array) => bytes.subarray(0, SNIFF_BYTES).includes(0);

const isContinuation = (byte: number | undefined) => byte !== undefined && (byte & 0xc0) === 0x80;

/** The first index at or after `at` that starts a character. */
export const charStart = (bytes: Uint8Array, at: number) => {
  let index = at;
  while (index < bytes.length && isContinuation(bytes[index])) {
    if (index - at === MAX_CONTINUATION) return at;
    index += 1;
  }
  return index;
};

/** Where `bytes` end, less a character their last bytes only begin. */
export const wholeCharsEnd = (bytes: Uint8Array) => {
  let start = bytes.length - 1;
  while (start > 0 && isContinuation(bytes[start]) && bytes.length - start <= MAX_CONTINUATION) {
    start -= 1;
  }
  const lead = bytes[start] ?? 0;
  const length = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return start < 0 || bytes.length - start >= length ? bytes.length : start;
};

/**
 * Where a page ends inside one long line: on a character, and never between a CR and the LF the
 * next page may start with, which would show as two line breaks.
 */
const charsEnd = (bytes: Uint8Array) => {
  const end = wholeCharsEnd(bytes);
  const whole = end === 0 ? bytes.length : end;
  return whole > 1 && bytes[whole - 1] === RETURN ? whole - 1 : whole;
};

/**
 * Where a page read from inside the file starts: after its first newline before `before`, so it
 * opens on a whole line, or on a character when the line goes on past `before`, or when that
 * newline is its last byte and would leave nothing of it.
 */
export const headCut = (bytes: Uint8Array, before = bytes.length) => {
  const newline = bytes.indexOf(NEWLINE);
  return newline !== -1 && newline < before && newline + 1 < bytes.length
    ? newline + 1
    : charStart(bytes, 0);
};

/** Where a page's whole lines end: after its last newline, or at a character in one long line. */
export const tailCut = (bytes: Uint8Array) => {
  const newline = bytes.lastIndexOf(NEWLINE);
  return newline === -1 ? charsEnd(bytes) : newline + 1;
};

/**
 * Where a page read around byte `into` ends: after its last whole line, unless that would cut
 * `into` away (a long last line), then on a character as late as can be.
 */
export const tailCutAfter = (bytes: Uint8Array, into: number) => {
  const cut = tailCut(bytes);
  return cut > into ? cut : Math.max(cut, charsEnd(bytes));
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
  /** The file's size when the match was found: newer than the window's, for a growing log. */
  readonly size?: number;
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
  /** Separate from window reads so unmounting `<CodeArea>` during `reload()` does not abort the reload's sniff. */
  #sniffGeneration = 0;
  #sniffing: AbortController | null = null;
  #wheeled = 0;
  #settling: ReturnType<typeof setTimeout> | undefined;
  #framed = 0;
  #detach: (() => void) | null = null;
  /** Where the file opens. */
  readonly #opening: "start" | "end";
  /** The editor a read last landed in: a new one (remounted, or the file reloaded) shows nothing. */
  #shown: CodeWindow | null = null;

  constructor(read: Reader, size: number, opening: "start" | "end") {
    this.#read = read;
    this.#opening = opening;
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
    this.#cancelSniff();
    const generation = this.#sniffGeneration;
    const sniffing = new AbortController();
    this.#sniffing = sniffing;
    try {
      const head = await this.#read({ from: 0, to: SNIFF_BYTES }, sniffing.signal);
      if (sniffing.signal.aborted || generation !== this.#sniffGeneration) return;
      const phase = looksBinary(head.bytes) ? "binary" : "text";
      this.#set({
        phase,
        size: head.size,
        loading: false,
        error: null,
      });
      if (this.#window !== null && phase === "text") this.#start();
    } catch (error) {
      if (sniffing.signal.aborted || generation !== this.#sniffGeneration) return;
      this.#set({ loading: false, error });
    } finally {
      if (this.#sniffing === sniffing) this.#sniffing = null;
    }
  };

  /** The editor to show the window in, once it is mounted; `null` once it is gone. */
  readonly attach = (window: CodeWindow | null) => {
    this.#detach?.();
    this.#detach = null;
    this.#window = window;
    if (window === null) {
      this.#cancel();
      clearTimeout(this.#settling);
      cancelAnimationFrame(this.#framed);
      return;
    }
    this.#detach = this.#listen(window.scroller);
    if (this.#state.phase === "text") this.#start();
  };

  /**
   * Fills an editor that shows nothing yet: with the file's opening page, or, in one remounted (as
   * React's StrictMode does), where the last one was.
   */
  #start() {
    const window = this.#window;
    if (window === null || window === this.#shown) return;
    void this.open(this.#pages.length === 0 ? this.#opening : this.#state.top);
  }

  /** Drops the read under way: what it would show is no longer wanted. */
  #cancel() {
    this.#generation += 1;
    this.#reading?.abort();
    this.#reading = null;
    if (this.#state.loading && this.#state.phase !== "sniffing") this.#set({ loading: false });
  }

  /** Drops any sniff under way so an obsolete result can never overwrite a reload or unmount. */
  #cancelSniff() {
    this.#sniffGeneration += 1;
    this.#sniffing?.abort();
    this.#sniffing = null;
  }

  /**
   * Reads the file anew from its first bytes, as it is now: an upload replaced it, maybe with a
   * binary file. The editor showing the old one is dropped, and a new one opens it.
   */
  readonly reload = (size: number) => {
    this.#cancel();
    this.#cancelSniff();
    this.#pages = [];
    this.#firstLine = null;
    this.#shown = null;
    this.#set({ phase: "sniffing", size, start: 0, end: 0, top: 0, topLine: null, loading: true });
    return this.sniff();
  };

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
  #settle(autoSide?: "start" | "end") {
    const window = this.#window;
    if (window === null || window !== this.#shown || this.#state.loading) return;
    // Chrome's wheel animation keeps its own target while wheel events come: wait for a pause.
    const sinceWheel = performance.now() - this.#wheeled;
    if (sinceWheel < WHEEL_PAUSE_MS) {
      clearTimeout(this.#settling);
      this.#settling = setTimeout(() => this.#settle(autoSide), WHEEL_PAUSE_MS - sinceWheel);
      return;
    }
    const { scrollTop, scrollHeight, clientHeight } = window.scroller;
    const edge = clientHeight * EDGE_SCREENS;
    const { start, end, size } = this.#state;
    const nearTop = scrollTop < edge && start > 0;
    const nearBottom = scrollHeight - scrollTop - clientHeight < edge && end < size;
    // When both edges fit inside the edge margin (e.g. an unwrapped single-line file) and the
    // window is already full, stop extending so top and bottom never ping-pong evictions.
    if (nearTop && nearBottom) {
      let chars = 0;
      for (const page of this.#pages) chars += page.chars;
      if (chars >= MAX_WINDOW_CHARS) return;
    }
    if (nearTop && (autoSide === undefined || autoSide === "start")) void this.#extend("start");
    else if (nearBottom && (autoSide === undefined || autoSide === "end")) void this.#extend("end");
  }

  /**
   * Runs one read at a time, dropping the one before. `readOn`: once it lands, look whether the
   * view is still near the same edge. Never after a jump: its scroll lands a frame or two later,
   * and a page put above the view meanwhile would pin it where it was. A task that moved the window
   * on by nothing, or had to evict pages at the window cap, returns `false` and stops reading on.
   */
  async #load(
    task: (signal: AbortSignal, generation: number) => Promise<boolean | undefined>,
    readOn: "start" | "end" | false,
  ) {
    this.#reading?.abort();
    const reading = new AbortController();
    this.#reading = reading;
    this.#set({ loading: true });
    try {
      const moved = await task(reading.signal, this.#generation);
      // Dropped for a newer read, or the editor gone: that one says when it is done.
      if (reading.signal.aborted) return;
      this.#set({ loading: false, error: null });
      // Still near the same edge, with room left in the window: read on.
      if (readOn !== false && moved !== false) requestAnimationFrame(() => this.#settle(readOn));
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
        at === "end" ? { last: PAGE_BYTES } : pageAround(at, hit?.size ?? this.#state.size),
        signal,
      );
      const window = this.#window;
      if (window === null || signal.aborted) return false;
      const { bytes, start, size } = read;
      const into = at === "end" ? bytes.length : Math.max(0, Math.min(at - start, bytes.length));
      const head = start === 0 ? 0 : headCut(bytes, into);
      const atEof = start + bytes.length >= size;
      const cut = atEof ? bytes.length : Math.max(head, tailCutAfter(bytes, into));
      const text = decode(bytes.subarray(head, cut));
      const beforeBytes = bytes.subarray(head, head + Math.max(0, into - head));
      const caret = at === "end" ? text.length : decode(beforeBytes).length;
      const linesBefore = countLines(text.slice(0, caret));
      const candidateLine =
        hit === undefined || hasBareCr(beforeBytes) ? null : hit.line - linesBefore;
      this.#firstLine =
        start + head === 0
          ? 1
          : candidateLine !== null && candidateLine >= 1
            ? candidateLine
            : null;
      this.#pages = [
        { start: start + head, end: start + cut, chars: text.length, lines: countLines(text) },
      ];
      window.replace(text, {
        firstLine: this.#firstLine,
        at: caret,
        y: at === "end" ? "end" : at === 0 ? "start" : "center",
        select: hit === undefined ? undefined : { from: caret, to: caret + hit.length },
      });
      this.#shown = window;
      this.#set({ size, start: start + head, end: start + cut });
      this.#track();
      return true;
    }, false);
  };

  /**
   * Goes to the file's start or end: in the window when it holds it, else read anew. A jump under
   * way is dropped either way: the last one asked for wins.
   */
  readonly edge = (side: "start" | "end") => {
    const holds = side === "start" ? this.#state.start === 0 : this.#state.end >= this.#state.size;
    const window = this.#window;
    if (holds && window !== null && window === this.#shown) {
      this.#cancel();
      window.reveal(side);
    } else {
      void this.open(side);
    }
  };

  #prependPage(window: CodeWindow, start: number, from: number, bytes: Uint8Array) {
    const head = from === 0 ? 0 : headCut(bytes);
    const keptBytes = bytes.subarray(head);
    const text = decode(keptBytes);
    const page = { start: from + head, end: start, chars: text.length, lines: countLines(text) };
    const dropped = overflowOf([page, ...this.#pages], "end");
    this.#pages = [page, ...this.#pages].slice(0, this.#pages.length + 1 - dropped.count);
    const previousFirst =
      this.#firstLine === null || hasBareCr(keptBytes) ? null : this.#firstLine - page.lines;
    this.#firstLine =
      page.start === 0 ? 1 : previousFirst !== null && previousFirst >= 1 ? previousFirst : null;
    window.extend("start", text, dropped.chars, this.#firstLine);
    return dropped.count;
  }

  #appendPage(window: CodeWindow, end: number, from: number, bytes: Uint8Array, size: number) {
    const cut = from + bytes.length >= size ? bytes.length : tailCut(bytes);
    const text = decode(bytes.subarray(0, cut));
    const page = { start: end, end: end + cut, chars: text.length, lines: countLines(text) };
    const dropped = overflowOf([...this.#pages, page], "start");
    this.#pages = [...this.#pages, page].slice(dropped.count);
    if (this.#firstLine !== null) this.#firstLine += dropped.lines;
    window.extend("end", text, dropped.chars, this.#firstLine);
    return dropped.count;
  }

  #extend(side: "start" | "end") {
    return this.#load(async (signal, generation) => {
      const { start, end } = this.#state;
      const span =
        side === "start"
          ? { from: Math.max(0, start - PAGE_BYTES), to: start }
          : { from: end, to: end + PAGE_BYTES };
      const read = await this.#read(span, signal);
      const window = this.#window;
      if (window === null || signal.aborted || generation !== this.#generation) return false;
      const expected = Math.min(span.to, read.size) - span.from;
      if (read.start !== span.from || read.bytes.length !== expected) {
        // The file shrank or was replaced under the window: show it as it is now.
        this.#set({ size: read.size });
        void this.open(Math.min(this.#state.top, read.size));
        return false;
      }
      if (read.bytes.length === 0) return false;
      const evicted =
        side === "start"
          ? this.#prependPage(window, start, span.from, read.bytes)
          : this.#appendPage(window, end, span.from, read.bytes, read.size);
      const first = this.#pages[0];
      const last = this.#pages.at(-1);
      this.#set({ size: read.size, start: first?.start ?? 0, end: last?.end ?? 0 });
      this.#track();
      return evicted === 0;
    }, side);
  }

  readonly dispose = () => {
    this.#cancelSniff();
    this.attach(null);
  };
}
