/**
 * Literal text search over a file streamed from disk, in bounded memory.
 *
 * Literal only: a caller's regular expression, run on the node's event loop, could backtrack for
 * minutes. Every comparison happens on bytes, so offsets are exact whatever the file holds
 * (invalid UTF-8, terminal escapes). Case-insensitive search compares a folded copy of each block
 * that is byte for byte as long as the original, each character in place: the query and the file
 * fold by one rule, a character to its lowercase where that keeps its UTF-8 length (nearly every
 * letter), else not at all.
 *
 * Whole lines are searched a block at a time; a line longer than {@link SEGMENT_BYTES} is searched
 * in pieces, each piece keeping the end of the one before it so a match across the cut is found
 * once, and so one huge line never piles up in memory.
 */
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

export interface Match {
  /** 1-based line of the match's first byte. */
  readonly line: number;
  /** The match's first byte in the file. */
  readonly offset: number;
  /** Its line, or the part of a long line around it. */
  readonly text: string;
  /** Where the match is in `text`, in UTF-16 code units. */
  readonly from: number;
  readonly to: number;
  readonly clippedBefore: boolean;
  readonly clippedAfter: boolean;
}

export interface Options {
  /** Text within one line: a newline in it never matches. */
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly limit: number;
}

export type Result =
  | {
      readonly _tag: "searched";
      readonly matches: ReadonlyArray<Match>;
      /** More matches follow the last one returned. */
      readonly truncated: boolean;
    }
  | { readonly _tag: "binary" };

const NEWLINE = 0x0a;
const RETURN = 0x0d;
/** A NUL among the first bytes marks a binary file, as `grep` and the panel tell them. */
const SNIFF_BYTES = 8192;
/** Longest piece of one line searched at once. */
export const SEGMENT_BYTES = 64 * 1024;
/** Bytes of a long line kept before a match, and at most in an excerpt. */
const BEFORE_BYTES = 120;
const EXCERPT_BYTES = 480;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
// An SGR or other CSI escape: logs written by colouring loggers. Left out of excerpts.
// oxlint-disable-next-line no-control-regex -- matches terminal escapes on purpose.
const ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]/gu;

const textOf = (bytes: Uint8Array) => decoder.decode(bytes).replaceAll(ESCAPES, "");

const isContinuation = (byte: number | undefined) => byte !== undefined && (byte & 0xc0) === 0x80;

/**
 * Continuation bytes a character has at most. Past them a run of continuation bytes is not UTF-8:
 * a boundary is not looked for further, so malformed bytes never pile up behind one.
 */
const MAX_CONTINUATION = 3;

/** The first index at or after `at` that starts a character. */
const charStartFrom = (bytes: Uint8Array, at: number, limit = bytes.length) => {
  let index = at;
  while (index < limit && isContinuation(bytes[index])) {
    if (index - at === MAX_CONTINUATION) return at;
    index += 1;
  }
  return index;
};

/** The last index at or before `at` that starts a character. */
const charStartBefore = (bytes: Uint8Array, at: number, limit = 0) => {
  let index = at;
  while (index > limit && isContinuation(bytes[index])) {
    if (at - index === MAX_CONTINUATION) return at;
    index -= 1;
  }
  return index;
};

/** Where `bytes` end, less a character the last bytes only begin. */
const wholeCharsEnd = (bytes: Uint8Array) => {
  const start = charStartBefore(bytes, bytes.length - 1);
  const lead = bytes[start] ?? 0;
  const length = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return bytes.length - start >= length ? bytes.length : start;
};

const LOWER_ASCII = Uint8Array.from({ length: 256 }, (_, byte) =>
  byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte,
);

/** Past this, no code point has a lowercase (Unicode 16 ends cased letters at U+1E921). */
const CASED_END = 0x2_0000;

/**
 * Characters that fold otherwise one at a time than in a whole string's lowercase: those whose
 * lowercase has another UTF-8 length (`İ`, `ẞ`, `K`), and `Σ`, lowercased by its place in a word.
 * Built on the first case-insensitive search.
 */
let unfolded: RegExp | undefined;
const unfoldedOf = () => {
  if (unfolded !== undefined) return unfolded;
  const chars = ["Σ"];
  for (let point = 0x80; point < CASED_END; point += 1) {
    if (point >= 0xd800 && point <= 0xdfff) continue;
    const char = String.fromCodePoint(point);
    const lower = char.toLowerCase();
    if (lower !== char && encoder.encode(lower).length !== encoder.encode(char).length) {
      chars.push(char);
    }
  }
  unfolded = new RegExp(`[${chars.join("")}]`, "u");
  return unfolded;
};

/** Each character's lowercase where it is as long in UTF-8, by code point. */
const folds = new Map<number, Uint8Array | null>();
const foldOf = (point: number) => {
  let folded = folds.get(point);
  if (folded === undefined) {
    const char = String.fromCodePoint(point);
    const lower = encoder.encode(char.toLowerCase());
    folded = lower.length === encoder.encode(char).length ? lower : null;
    folds.set(point, folded);
  }
  return folded;
};

/** The code point of the well-formed character at `at`, `length` bytes long, or `null`. */
const pointAt = (bytes: Uint8Array, at: number, length: number) => {
  if (at + length > bytes.length) return null;
  let point = (bytes[at] ?? 0) & (0x7f >> length);
  for (let index = at + 1; index < at + length; index += 1) {
    const byte = bytes[index] ?? 0;
    if (!isContinuation(byte)) return null;
    point = (point << 6) | (byte & 0x3f);
  }
  const least = length === 2 ? 0x80 : length === 3 ? 0x800 : 0x1_0000;
  const surrogate = point >= 0xd800 && point <= 0xdfff;
  return point < least || point > 0x10_ffff || surrogate ? null : point;
};

/** Folds character by character: anything not UTF-8 stays as it is. */
const foldEach = (bytes: Uint8Array) => {
  const folded = new Uint8Array(bytes.length);
  let at = 0;
  while (at < bytes.length) {
    const lead = bytes[at] ?? 0;
    if (lead < 0x80) {
      folded[at] = LOWER_ASCII[lead] ?? lead;
      at += 1;
      continue;
    }
    const length = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    const point = length === 1 ? null : pointAt(bytes, at, length);
    if (point === null) {
      folded[at] = lead;
      at += 1;
      continue;
    }
    folded.set(foldOf(point) ?? bytes.subarray(at, at + length), at);
    at += length;
  }
  return folded;
};

/**
 * Folds as {@link foldEach} does, through V8's string lowercasing (several times faster than a
 * loop in JS); `null` unless the bytes are UTF-8 and hold no character it would fold otherwise.
 */
const foldFast = (bytes: Uint8Array) => {
  let text: string;
  try {
    text = strict.decode(bytes);
  } catch {
    return null;
  }
  if (unfoldedOf().test(text)) return null;
  const folded = encoder.encode(text.toLowerCase());
  return folded.length === bytes.length ? folded : null;
};

/** Folds a block; line by line when one cannot fold fast, so only those lines fold slowly. */
const foldLines = (bytes: Uint8Array) => {
  const whole = foldFast(bytes);
  if (whole !== null) return whole;
  const folded = new Uint8Array(bytes.length);
  let start = 0;
  while (start < bytes.length) {
    const newline = bytes.indexOf(NEWLINE, start);
    const end = newline === -1 ? bytes.length : newline + 1;
    const line = bytes.subarray(start, end);
    folded.set(foldFast(line) ?? foldEach(line), start);
    start = end;
  }
  return folded;
};

const asBuffer = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);

const concat = (head: Uint8Array, tail: Uint8Array): Uint8Array => {
  if (head.length === 0) return tail;
  const joined = new Uint8Array(head.length + tail.length);
  joined.set(head, 0);
  joined.set(tail, head.length);
  return joined;
};

const countNewlines = (bytes: Buffer, from: number, to: number) => {
  let count = 0;
  for (let at = bytes.indexOf(NEWLINE, from); at !== -1 && at < to;) {
    count += 1;
    at = bytes.indexOf(NEWLINE, at + 1);
  }
  return count;
};

/**
 * Feeds a file's bytes in order, chunked any way, to {@link Scanner.push}; `finish` says what was
 * found once the last chunk is in or `push` asked for no more.
 */
export class Scanner {
  readonly #needle: Buffer;
  readonly #fold: boolean;
  readonly #limit: number;
  readonly #matches: Match[] = [];
  #truncated = false;
  #binary = false;
  #sniffed = 0;
  /** Bytes not searched to the end yet: the start of an unfinished line. */
  #pending: Uint8Array = new Uint8Array(0);
  /** File offset of `#pending[0]`. */
  #offset = 0;
  /** Leading bytes of `#pending` already searched, kept so a match across a cut is found. */
  #searched = 0;
  /** Line number and file offset of the line `#pending` starts in. */
  #line = 1;
  #lineStart = 0;
  /** File offset just past the last match. */
  #after = 0;

  constructor({ query, caseSensitive, limit }: Options) {
    const needle = encoder.encode(query);
    this.#needle = asBuffer(caseSensitive ? needle : foldEach(needle));
    this.#fold = !caseSensitive;
    this.#limit = limit;
  }

  /** Bytes held back to search with the next chunk: a line's start, or a cut line's end. */
  get held() {
    return this.#pending.length;
  }

  get done() {
    return this.#binary || this.#truncated;
  }

  /** Searches `chunk`; false once nothing more needs reading. */
  push(chunk: Uint8Array): boolean {
    if (this.done || chunk.length === 0) return !this.done;
    if (this.#sniffed < SNIFF_BYTES) {
      const sniff = chunk.subarray(0, SNIFF_BYTES - this.#sniffed);
      this.#sniffed += sniff.length;
      if (sniff.includes(0)) {
        this.#binary = true;
        return false;
      }
    }
    this.#pending = concat(this.#pending, chunk);
    const last = this.#pending.lastIndexOf(NEWLINE);
    if (last !== -1) {
      this.#scan(last + 1, true);
    } else if (this.#pending.length - this.#searched >= SEGMENT_BYTES) {
      this.#scan(wholeCharsEnd(this.#pending), false);
    }
    return !this.done;
  }

  finish(): Result {
    if (this.#binary) return { _tag: "binary" };
    if (!this.done && this.#pending.length > this.#searched) {
      this.#scan(this.#pending.length, true);
    }
    return { _tag: "searched", matches: this.#matches, truncated: this.#truncated };
  }

  /**
   * Searches `#pending` up to `end`. `ended`: `end` closes a line (after a newline, or at the
   * file's end); otherwise it cuts a long line, and the bytes before it that a match across the cut
   * could start in stay pending.
   */
  #scan(end: number, ended: boolean) {
    const original = asBuffer(this.#pending.subarray(0, end));
    const hay = this.#fold ? asBuffer(foldLines(original)) : original;
    const needle = this.#needle;
    let counted = 0;
    let line = this.#line;
    // A match that ends in what was searched before a cut was found then; matches never overlap.
    const first = Math.max(0, this.#searched - needle.length + 1, this.#after - this.#offset);
    for (
      let at = hay.indexOf(needle, first);
      at !== -1;
      at = hay.indexOf(needle, at + needle.length)
    ) {
      if (this.#matches.length === this.#limit) {
        this.#truncated = true;
        return;
      }
      line += countNewlines(original, counted, at);
      counted = at;
      this.#after = this.#offset + at + needle.length;
      this.#matches.push(this.#matchAt(original, at, line, ended));
    }
    line += countNewlines(original, counted, end);
    const lastNewline = original.lastIndexOf(NEWLINE);
    if (lastNewline !== -1) this.#lineStart = this.#offset + lastNewline + 1;
    if (ended) {
      this.#line = line;
      this.#advance(end, 0);
      return;
    }
    // Keep enough of the cut line to find a match across the cut, from a character's start.
    const keep = Math.max(needle.length - 1, BEFORE_BYTES);
    const from = charStartBefore(original, Math.max(0, end - keep));
    this.#line = line;
    this.#advance(from, end - from);
  }

  #advance(by: number, searched: number) {
    this.#pending = this.#pending.slice(by);
    this.#offset += by;
    this.#searched = searched;
  }

  #matchAt(block: Buffer, at: number, line: number, ended: boolean): Match {
    const end = at + this.#needle.length;
    const newlineBefore = at === 0 ? -1 : block.lastIndexOf(NEWLINE, at - 1);
    const lineFrom = newlineBefore + 1;
    const newlineAfter = block.indexOf(NEWLINE, at);
    // The line goes on past this block when the block cuts it, or ends with it unfinished.
    const lineTo = newlineAfter === -1 ? block.length : newlineAfter;
    const continues = newlineAfter === -1 && !ended;
    let from = Math.max(lineFrom, at - BEFORE_BYTES);
    let to = Math.min(lineTo, Math.max(end, from + EXCERPT_BYTES));
    from = Math.max(lineFrom, Math.min(from, to - EXCERPT_BYTES));
    from = charStartFrom(block, from, at);
    to = to >= end ? charStartBefore(block, to, end) : to;
    // A CRLF line's excerpt leaves out its CR.
    const shownTo = to === lineTo && block[to - 1] === RETURN && to - 1 >= end ? to - 1 : to;
    const before = textOf(block.subarray(from, at));
    const hit = textOf(block.subarray(at, end));
    const after = textOf(block.subarray(end, shownTo));
    const lineStart = lineFrom === 0 ? this.#lineStart : this.#offset + lineFrom;
    return {
      line,
      offset: this.#offset + at,
      text: before + hit + after,
      from: before.length,
      to: before.length + hit.length,
      clippedBefore: this.#offset + from > lineStart,
      clippedAfter: to < lineTo || continues,
    };
  }
}

/** Searches `content` as {@link Scanner} does, reading no further than it needs to. */
export const search = <E, R>(content: Stream.Stream<Uint8Array, E, R>, options: Options) =>
  Effect.suspend(() => {
    const scanner = new Scanner(options);
    return Effect.map(
      Stream.runForEachWhile(content, (chunk) => Effect.sync(() => scanner.push(chunk))),
      () => scanner.finish(),
    );
  });
