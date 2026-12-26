export interface Pattern {
  readonly bytes: Uint8Array;
  /** Any `piece` bytes of it, starting at a multiple of `step`, are a match of their own. */
  readonly piece: number;
  readonly step: number;
}

interface Span {
  readonly start: number;
  readonly end: number;
}

interface Scan {
  /** Where patterns are, in order. Those that overlap are one span. */
  readonly spans: ReadonlyArray<Span>;
  /** Where the first pattern starts that the end of the text cuts short, else the text's length. */
  readonly open: number;
  /** From where on the text has to wait for what follows it. A pattern can also start before. */
  readonly wait: number;
  /** How many bytes follow `open`, terminal codes left out. */
  readonly rest: number;
}

const PAIRS = 65_536;
const FREE = -1;
const QUIET = 1;
const WAITS = 2;
const END = 4;
const NEWLINE = 0x0a;
const ESCAPE = 0x1b;
const BRACKET = 0x5b;

const piecesIn = ({ bytes, piece, step }: Pattern) =>
  1 + Math.ceil(Math.max(0, bytes.length - piece) / step);

export const sizeOf = (pattern: Pattern) =>
  piecesIn(pattern) * Math.min(pattern.piece, pattern.bytes.length);

/** A trie in one open-addressed table: a node is the slot that holds its parent and its byte. */
class Trie {
  readonly #keys: Int32Array;
  readonly #shift: number;
  /** What each node is: `END`, and `QUIET` or `WAITS` if longer pieces go through it. */
  readonly flags: Uint8Array;
  readonly root: number;

  constructor(most: number) {
    const bits = Math.ceil(Math.log2(Math.max(2, most * 1.5)));
    this.root = 2 ** bits;
    this.#keys = new Int32Array(this.root).fill(FREE);
    this.#shift = 32 - bits;
    this.flags = new Uint8Array(this.root + 1);
  }

  child(node: number, byte: number, isNew = false) {
    const key = node * 256 + byte;
    let slot = Math.imul(key, 0x9e3779b1) >>> this.#shift;
    for (;;) {
      const found = this.#keys[slot];
      if (found === key) return slot;
      if (found === FREE) break;
      slot = (slot + 1) & (this.root - 1);
    }
    if (!isNew) return FREE;
    this.#keys[slot] = key;
    return slot;
  }
}

/** `text` without its terminal codes, such as colours, and where each byte that is left was. */
const withoutCodes = (text: Uint8Array) => {
  const bytes = new Uint8Array(text.length);
  const places = new Int32Array(text.length);
  let length = 0;
  for (let at = 0; at < text.length; at += 1) {
    if (text[at] === ESCAPE) {
      if (text[at + 1] !== BRACKET) continue;
      at += 2;
      while (((text[at] ?? 0) & 0xe0) === 0x20) at += 1;
      continue;
    }
    bytes[length] = text[at] ?? 0;
    places[length] = at;
    length += 1;
  }
  return { bytes: bytes.subarray(0, length), places };
};

/**
 * As in Wu and Manber's search, a table of byte pairs says how far the next pattern is at least. A
 * trie then checks what is there, so a byte costs at most the longest piece, whatever the patterns.
 */
export class Matcher {
  readonly isEmpty: boolean;
  readonly #longest: number;
  readonly #window: number;
  readonly #shifts: Uint8Array;
  readonly #trie: Trie;

  constructor(patterns: ReadonlyArray<Pattern>) {
    let total = 0;
    let longest = 0;
    let window = Infinity;
    for (const pattern of patterns) {
      const length = Math.min(pattern.piece, pattern.bytes.length);
      total += sizeOf(pattern);
      longest = Math.max(longest, length);
      window = Math.min(window, length);
    }
    this.isEmpty = patterns.length === 0;
    this.#longest = longest;
    this.#window = window;
    this.#shifts = new Uint8Array(this.isEmpty ? 0 : PAIRS).fill(window - 1);
    this.#trie = new Trie(total);
    for (const pattern of patterns) {
      const { bytes, piece, step } = pattern;
      const last = Math.max(0, bytes.length - piece);
      // Overlapping pieces are many, and most text ends with the first bytes of one.
      const quiet = step < piece ? step : 0;
      for (let index = 0; index < piecesIn(pattern); index += 1) {
        const from = Math.min(index * step, last);
        this.#add(bytes, from, Math.min(from + piece, bytes.length), quiet);
      }
    }
  }

  #add(bytes: Uint8Array, from: number, to: number, quiet: number) {
    for (let shift = this.#window - 2; shift >= 0; shift -= 1) {
      const at = from + this.#window - 2 - shift;
      const pair = (bytes[at] ?? 0) * 256 + (bytes[at + 1] ?? 0);
      this.#shifts[pair] = Math.min(this.#shifts[pair] ?? 0, shift);
    }
    const { flags, root } = this.#trie;
    let node = root;
    for (let at = from; at < to; at += 1) {
      flags[node] = (flags[node] ?? 0) | (at - from < quiet ? QUIET : WAITS);
      node = this.#trie.child(node, bytes[at] ?? 0, true);
    }
    flags[node] = (flags[node] ?? 0) | END;
  }

  /** Where the longest pattern at `start` ends, or `start` without one. */
  #matchAt(text: Uint8Array, start: number) {
    const { flags, root } = this.#trie;
    let end = start;
    let node = root;
    for (let at = start; at < text.length; at += 1) {
      node = this.#trie.child(node, text[at] ?? 0);
      if (node === FREE) return end;
      if (((flags[node] ?? 0) & END) !== 0) end = at + 1;
    }
    return end;
  }

  /** From `start` on, where the end of `text` is the start of a pattern of one of `kinds`. */
  #openFrom(text: Uint8Array, start: number, kinds: number) {
    for (let open = start; open < text.length; open += 1) {
      let node = this.#trie.root;
      for (let at = open; at < text.length && node !== FREE; at += 1) {
        node = this.#trie.child(node, text[at] ?? 0);
      }
      if (((this.#trie.flags[node] ?? 0) & kinds) !== 0) return open;
    }
    return text.length;
  }

  #search(text: Uint8Array, isWhole: boolean): Scan {
    const spans: Array<{ start: number; end: number }> = [];
    const window = this.#window;
    let at = 0;
    while (at <= text.length - window) {
      const pair = (text[at + window - 2] ?? 0) * 256 + (text[at + window - 1] ?? 0);
      const shift = this.#shifts[pair] ?? 0;
      if (shift > 0) {
        at += shift;
        continue;
      }
      const end = this.#matchAt(text, at);
      if (end > at) {
        const before = spans.at(-1);
        if (before !== undefined && at < before.end) before.end = Math.max(before.end, end);
        else spans.push({ start: at, end });
      }
      at += 1;
    }
    // No pattern has a line break.
    const tail = Math.max(text.length - this.#longest, text.lastIndexOf(NEWLINE)) + 1;
    const open = isWhole ? text.length : this.#openFrom(text, Math.max(0, tail), QUIET | WAITS);
    const wait = this.#openFrom(text, open, WAITS);
    return { spans, open, wait, rest: text.length - open };
  }

  /** `isWhole`: nothing follows `text`, so its end is not the start of anything. */
  scan(text: Uint8Array, isWhole = false): Scan {
    if (this.isEmpty) return { spans: [], open: text.length, wait: text.length, rest: 0 };
    if (!text.includes(ESCAPE)) return this.#search(text, isWhole);
    const { bytes, places } = withoutCodes(text);
    const { spans, open, wait, rest } = this.#search(bytes, isWhole);
    return {
      spans: spans.map(({ start, end }) => ({
        start: places[start] ?? 0,
        end: (places[end - 1] ?? 0) + 1,
      })),
      open: open === bytes.length ? text.length : (places[open] ?? 0),
      wait: wait === bytes.length ? text.length : (places[wait] ?? 0),
      rest,
    };
  }
}
