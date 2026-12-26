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
  readonly spans: ReadonlyArray<Span>;
  /** Where the first pattern starts that the end of the text cuts short, else the text's length. */
  readonly open: number;
  /** From where on the text has to wait for what follows it. A pattern can also start before. */
  readonly wait: number;
  /** How much of a pattern the end of the text has at most, terminal codes left out. */
  readonly rest: number;
}

const PAIRS = 65_536;
const FREE = -1;
const QUIET = 1;
const WAITS = 2;
const END = 4;
const NEWLINE = 0x0a;
const ESCAPE = 0x1b;
/** The first byte of the other characters that can start a code. */
const C1 = 0xc2;
/** The most bytes that a secret and the codes between its characters take up. */
const SPREAD = 4096;
/** Every text ends with the first bytes of one of many overlapping pieces. */
const QUIET_BYTES = 4;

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

/* oxlint-disable no-control-regex -- these characters are what starts and ends a code. */
/** A code as terminals read it, up to where it breaks off: a string, a CSI or a short one. */
const CODE =
  /(?:\x1b[\]PX^_]|\xc2[\x90\x98\x9d-\x9f])(?:[^\x07\x1b\n\xc2]|\xc2[^\x07\x1b\n\x9c]){0,4096}\x07?|(?:\x1b\[|\xc2\x9b)[0-?]*[ -/]*[@-~]?|\x1b[ -/]*[0-~]?|\xc2(?:\x9c|$)/y;
/**
 * At least what `stripVTControlCharacters` removes, as clients show text without it. That depends on
 * how the code ends, which can come later, so this also has the rest of a word right after a code.
 */
const STRIPPED = /(?:\x1b|\xc2\x9b)[[\]()#;?]{0,8}[-\w/#&.:=?%@~;]*[<>\x07]?/y;
/* oxlint-enable no-control-regex */

/** Where `code` ends if it is at `at`, else `at`. */
const endOf = (code: RegExp, text: string, at: number) => {
  code.lastIndex = at;
  return code.test(text) ? code.lastIndex : at;
};

const latinOf = (text: Uint8Array) =>
  Buffer.from(text.buffer, text.byteOffset, text.length).toString("latin1");

/** Where a code may start in `text`. */
const codesIn = (text: Uint8Array) => {
  const starts: Array<number> = [];
  if (!text.includes(ESCAPE) && !text.includes(C1)) return starts;
  for (let at = 0; at < text.length; at += 1) {
    if (text[at] === ESCAPE) starts.push(at);
    // Not the other characters that share this byte, such as a no-break space.
    else if (text[at] === C1 && (text[at + 1] ?? 0x9f) < 0xa0) starts.push(at);
  }
  return starts;
};

/** The start of a pattern: `node` is where it is in the trie, and `length` how much of it is there. */
interface Partial {
  readonly node: number;
  readonly start: number;
  readonly length: number;
}

/** Of those that need the same bytes next, only the last to start is kept. */
const keep = (all: Array<Partial>, one: Partial) => {
  const same = all.findIndex(({ node }) => node === one.node);
  if (same === -1) all.push(one);
  else if ((all[same]?.start ?? 0) < one.start) all[same] = one;
};

/** In order, with those that overlap as one. */
const joined = (spans: ReadonlyArray<Span>) => {
  const all: Array<{ start: number; end: number }> = [];
  for (const { start, end } of spans.toSorted((a, b) => a.start - b.start)) {
    const before = all.at(-1);
    if (before !== undefined && start < before.end) before.end = Math.max(before.end, end);
    else all.push({ start, end });
  }
  return all;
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
  /** The pairs that a pattern starts with. */
  readonly #firsts: Uint8Array;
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
    this.#firsts = new Uint8Array(this.#shifts.length);
    this.#trie = new Trie(total);
    for (const pattern of patterns) {
      const { bytes, piece, step } = pattern;
      const last = Math.max(0, bytes.length - piece);
      const quiet = step < piece ? QUIET_BYTES : 0;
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
    this.#firsts[(bytes[from] ?? 0) * 256 + (bytes[from + 1] ?? 0)] = 1;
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

  /** What `one` is at `stop` if it goes on at `from`. Adds the patterns that end before to `spans`. */
  #follow(text: Uint8Array, one: Partial, from: number, stop: number, spans: Array<Span>) {
    const { start, length } = one;
    const { flags, root } = this.#trie;
    let { node } = one;
    for (let at = from; at < stop; at += 1) {
      node = this.#trie.child(node, text[at] ?? 0);
      if (node === FREE || at - start >= SPREAD) return undefined;
      if (one.node === root || ((flags[node] ?? 0) & END) === 0) continue;
      // One that ends here without a code in it is found already, and hides less.
      const end = at + 1;
      if (this.#matchAt(text.subarray(0, end), from - length) < end) spans.push({ start, end });
    }
    return { node, start, length: length + stop - from };
  }

  /** Adds what starts between `from` and `stop`, and is not over at `stop`, to `alive`. */
  #begin(text: Uint8Array, from: number, stop: number, alive: Array<Partial>) {
    for (let at = Math.max(from, stop - this.#longest); at < stop; at += 1) {
      const pair = (text[at] ?? 0) * 256 + (text[at + 1] ?? 0);
      if (at + 1 < stop && this.#firsts[pair] === 0) continue;
      const one = this.#follow(text, { node: this.#trie.root, start: at, length: 0 }, at, stop, []);
      if (one !== undefined) keep(alive, one);
    }
  }

  /**
   * Adds the patterns that codes interrupt to `spans`, and returns those that the end of `text` cuts
   * short. Programs, terminals and cuts disagree on where a code ends, so a pattern may go on
   * anywhere in one or right after it.
   */
  #searchAcross(text: Uint8Array, spans: Array<Span>) {
    const codes = codesIn(text);
    const latin = codes.length === 0 ? "" : latinOf(text);
    let alive: Array<Partial> = [];
    let parked: Array<Partial> = [];
    let parkedTo = 0;
    let before = 0;
    for (const [index, code] of codes.entries()) {
      this.#begin(text, before, code, alive);
      before = code;
      if (code > parkedTo) parked = [];
      for (const one of alive) keep(parked, one);
      alive = [];
      if (parked.length === 0) continue;
      parkedTo = Math.max(parkedTo, endOf(CODE, latin, code), endOf(STRIPPED, latin, code));
      const next = codes[index + 1] ?? text.length;
      for (let at = code; at <= parkedTo && at < next; at += 1) {
        for (const each of parked) {
          const one = this.#follow(text, each, at, next, spans);
          if (one !== undefined) keep(alive, one);
        }
      }
    }
    // No pattern has a line break.
    this.#begin(text, Math.max(before, text.lastIndexOf(NEWLINE) + 1), text.length, alive);
    const open = parkedTo === text.length ? [...parked, ...alive] : alive;
    return open.filter(({ start }) => text.length - start <= SPREAD);
  }

  /** `isWhole`: nothing follows `text`, so its end is not the start of anything. */
  scan(text: Uint8Array, isWhole = false): Scan {
    if (this.isEmpty) return { spans: [], open: text.length, wait: text.length, rest: 0 };
    const spans: Array<Span> = [];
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
      if (end > at) spans.push({ start: at, end });
      at += 1;
    }
    let open = text.length;
    let wait = text.length;
    let rest = 0;
    const cut = this.#searchAcross(text, spans);
    for (const { node, start, length } of isWhole ? [] : cut) {
      const kinds = this.#trie.flags[node] ?? 0;
      if ((kinds & (QUIET | WAITS)) === 0) continue;
      open = Math.min(open, start);
      if ((kinds & WAITS) !== 0) wait = Math.min(wait, start);
      rest = Math.max(rest, length);
    }
    return { spans: joined(spans), open, wait, rest };
  }
}
