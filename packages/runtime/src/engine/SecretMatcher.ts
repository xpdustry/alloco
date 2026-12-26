/**
 * Finds many patterns in bytes at once. As in Wu and Manber's search, a table of byte pairs says how
 * far the next pattern is at least, so most bytes are never read. A trie then checks what is there,
 * which keeps the worst case at the longest pattern per byte, however many patterns there are.
 */
interface Span {
  readonly start: number;
  readonly end: number;
}

interface Scan {
  /** Where patterns are, in order. Those that overlap or touch are one span. */
  readonly spans: ReadonlyArray<Span>;
  /** Where the first pattern starts that the end of the text cuts short, else the text's length. */
  readonly open: number;
}

const PAIRS = 65_536;
const FREE = -1;
/** Longer shifts save nothing and a byte holds them. */
const MAX_WINDOW = 32;

/** The children of trie nodes, by node and byte, in one open-addressed table. */
class Children {
  readonly #keys: Int32Array;
  readonly #nodes: Int32Array;
  readonly #mask: number;

  constructor(most: number) {
    const size = 2 ** Math.ceil(Math.log2(Math.max(2, most * 2)));
    this.#keys = new Int32Array(size).fill(FREE);
    this.#nodes = new Int32Array(size);
    this.#mask = size - 1;
  }

  #slotOf(key: number) {
    let slot = (Math.imul(key, 0x9e3779b1) >>> 15) & this.#mask;
    while (this.#keys[slot] !== FREE && this.#keys[slot] !== key) slot = (slot + 1) & this.#mask;
    return slot;
  }

  get(node: number, byte: number) {
    const key = node * 256 + byte;
    const slot = this.#slotOf(key);
    return this.#keys[slot] === key ? (this.#nodes[slot] ?? FREE) : FREE;
  }

  set(node: number, byte: number, child: number) {
    const key = node * 256 + byte;
    const slot = this.#slotOf(key);
    this.#keys[slot] = key;
    this.#nodes[slot] = child;
  }
}

export class Matcher {
  readonly isEmpty: boolean;
  readonly #window: number;
  readonly #longest: number;
  readonly #shifts: Uint8Array;
  readonly #children: Children;
  readonly #isEnd: Uint8Array;
  /** The length of the shortest pattern through each node. */
  readonly #shortest: Uint8Array;

  private constructor(patterns: ReadonlyArray<Uint8Array>) {
    let total = 0;
    let longest = 0;
    let window = MAX_WINDOW;
    for (const { length } of patterns) {
      total += length;
      longest = Math.max(longest, length);
      window = Math.min(window, length);
    }
    this.isEmpty = patterns.length === 0;
    this.#longest = longest;
    this.#window = window;
    this.#shifts = new Uint8Array(this.isEmpty ? 0 : PAIRS).fill(this.#window - 1);
    this.#children = new Children(total);
    this.#isEnd = new Uint8Array(total + 1);
    this.#shortest = new Uint8Array(total + 1).fill(255);
    let nodes = 1;
    for (const pattern of patterns) {
      for (let at = 0; at < this.#window - 1; at += 1) {
        const pair = (pattern[at] ?? 0) * 256 + (pattern[at + 1] ?? 0);
        const shift = this.#window - 2 - at;
        this.#shifts[pair] = Math.min(this.#shifts[pair] ?? 0, shift);
      }
      let node = 0;
      for (const byte of pattern) {
        let child = this.#children.get(node, byte);
        if (child === FREE) {
          child = nodes;
          nodes += 1;
          this.#children.set(node, byte, child);
        }
        node = child;
        this.#shortest[node] = Math.min(this.#shortest[node] ?? 255, pattern.length);
      }
      this.#isEnd[node] = 1;
    }
  }

  static of(patterns: ReadonlyArray<Uint8Array>) {
    return new Matcher(patterns);
  }

  /** Where the longest pattern at `start` ends, or `start` without one. */
  #matchAt(text: Uint8Array, start: number) {
    let end = start;
    let node = 0;
    for (let at = start; at < text.length; at += 1) {
      node = this.#children.get(node, text[at] ?? 0);
      if (node === FREE) return end;
      if (this.#isEnd[node] === 1) end = at + 1;
    }
    return end;
  }

  /** The node that all of `text` from `start` leads to, if a pattern goes on from there. */
  #nodeOf(text: Uint8Array, start: number) {
    let node = 0;
    for (let at = start; at < text.length; at += 1) {
      node = this.#children.get(node, text[at] ?? 0);
      if (node === FREE) return FREE;
    }
    return node;
  }

  #hasChild(node: number) {
    for (let byte = 0; byte < 256; byte += 1) {
      if (this.#children.get(node, byte) !== FREE) return true;
    }
    return false;
  }

  #openIn(text: Uint8Array) {
    for (let at = Math.max(0, text.length - this.#longest + 1); at < text.length; at += 1) {
      const node = this.#nodeOf(text, at);
      if (node !== FREE && this.#hasChild(node)) return at;
    }
    return text.length;
  }

  scan(text: Uint8Array): Scan {
    const spans: Array<{ start: number; end: number }> = [];
    if (this.isEmpty) return { spans, open: text.length };
    const window = this.#window;
    const shifts = this.#shifts;
    const last = text.length - window;
    let at = 0;
    while (at <= last) {
      const pair = (text[at + window - 2] ?? 0) * 256 + (text[at + window - 1] ?? 0);
      const shift = shifts[pair] ?? 0;
      if (shift > 0) {
        at += shift;
        continue;
      }
      const end = this.#matchAt(text, at);
      if (end > at) {
        const before = spans.at(-1);
        if (before !== undefined && at <= before.end) before.end = Math.max(before.end, end);
        else spans.push({ start: at, end });
      }
      at += 1;
    }
    return { spans, open: this.#openIn(text) };
  }

  /** The length of the shortest pattern that starts with all of `text` from `start`. */
  shortestFrom(text: Uint8Array, start: number) {
    const node = this.#nodeOf(text, start);
    return node === FREE ? 0 : (this.#shortest[node] ?? 0);
  }
}
