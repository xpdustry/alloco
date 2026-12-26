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
/** The last byte of the other character that starts a code. */
const CSI = 0x9b;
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

/** What `stripVTControlCharacters` removes, in the bytes of UTF-8. Clients show text without it. */
const CODE =
  // oxlint-disable-next-line no-control-regex -- these characters are what starts and ends a code.
  /(?:\x1b|\xc2\x9b)[[\]()#;?]{0,8}(?:(?:(?:;[-\w/#&.:=?%@~]+)*|[a-zA-Z\d]+(?:;[-\w/#&.:=?%@~]*)*)?(?:\x07|\x1b\\|\xc2\x9c)|(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~])/g;
/** Also one that the end of the text cuts short. */
const CODE_OR_CUT = new RegExp(
  String.raw`\x1b(?:\][-\w/#&.:=?%@~;]*\x1b?|[[()#;?]*[\d;]*)$|${CODE.source}`,
  "g",
);

/** `text` without its terminal codes, and where each byte that is left was. */
export const withoutCodes = (text: Uint8Array, isWhole: boolean) => {
  const bytes = new Uint8Array(text.length);
  const places = new Int32Array(text.length + 1);
  let length = 0;
  let at = 0;
  const keepTo = (end: number) => {
    for (; at < end; at += 1) {
      bytes[length] = text[at] ?? 0;
      places[length] = at;
      length += 1;
    }
  };
  const latin = Buffer.from(text.buffer, text.byteOffset, text.length).toString("latin1");
  for (const { index, 0: code } of latin.matchAll(isWhole ? CODE : CODE_OR_CUT)) {
    keepTo(index);
    at = index + code.length;
  }
  keepTo(text.length);
  places[length] = text.length;
  return { bytes: bytes.subarray(0, length), places };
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
    // No pattern has a line break.
    const tail = Math.max(text.length - this.#longest, text.lastIndexOf(NEWLINE)) + 1;
    const open = isWhole ? text.length : this.#openFrom(text, Math.max(0, tail), QUIET | WAITS);
    const wait = this.#openFrom(text, open, WAITS);
    return { spans: joined(spans), open, wait, rest: text.length - open };
  }

  /** `isWhole`: nothing follows `text`, so its end is not the start of anything. */
  scan(text: Uint8Array, isWhole = false): Scan {
    if (this.isEmpty) return { spans: [], open: text.length, wait: text.length, rest: 0 };
    const raw = this.#search(text, isWhole);
    if (!text.includes(ESCAPE) && !text.includes(CSI)) return raw;
    const { bytes, places } = withoutCodes(text, isWhole);
    if (bytes.length === text.length) return raw;
    // A code can have a secret inside, such as a link's address, so both count.
    const bare = this.#search(bytes, isWhole);
    const placeOf = (at: number) => places[at] ?? text.length;
    return {
      spans: joined([
        ...raw.spans,
        ...bare.spans.map(({ start, end }) => ({
          start: placeOf(start),
          end: placeOf(end - 1) + 1,
        })),
      ]),
      open: Math.min(raw.open, placeOf(bare.open)),
      wait: Math.min(raw.wait, placeOf(bare.wait)),
      rest: Math.max(raw.rest, bare.rest),
    };
  }
}
