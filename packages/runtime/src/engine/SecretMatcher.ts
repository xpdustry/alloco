export interface Pattern {
  readonly bytes: Uint8Array;
  /** Any `piece` bytes of it, starting at a multiple of `step`, are a match of their own. */
  readonly piece: number;
  readonly step: number;
}

export interface Span {
  readonly start: number;
  readonly end: number;
}

/** The start of a pattern, whose rest can still come. */
export interface Partial {
  /** Where it is in the trie. */
  readonly node: number;
  /** Where it starts at the earliest and at the latest: a code can have another start inside. */
  readonly start: number;
  readonly latest: number;
  /** Where the last of its bytes ends, before a code that may still go on. */
  readonly end: number;
  readonly length: number;
}

const PAIRS = 65_536;
const FREE = -1;
const QUIET = 1;
const WAITS = 2;
const END = 4;
const NEWLINE = 0x0a;
const ESCAPE = 0x1b;
const BELL = 0x07;
const CSI = 0x5b;
/** The first byte of the C1 controls, and of characters such as a no-break space. */
const C1 = 0xc2;
/** The most bytes that a secret and the codes between its characters take up. */
const SPREAD = 4096;
/** How many partial matches may go on at each byte on average, and how many can be saved up. */
const STEPS = 8;
const MOST_STEPS = 4096;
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
  /** Where a list of partial matches has each node, if it has it. */
  readonly #places: Uint16Array;
  /** How much work all searches did. */
  lookups = 0;
  readonly root: number;

  constructor(most: number) {
    const bits = Math.ceil(Math.log2(Math.max(2, most * 1.5)));
    this.root = 2 ** bits;
    this.#keys = new Int32Array(this.root).fill(FREE);
    this.#shift = 32 - bits;
    this.flags = new Uint8Array(this.root + 1);
    this.#places = new Uint16Array(this.root + 1);
  }

  child(node: number, byte: number, isNew = false) {
    this.lookups += 1;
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

  /**
   * Adds `one` to `all`. Those with the same node need the same bytes next, so they count as one.
   * Only for the list that was last empty or given to `list`.
   */
  keep(all: Array<Partial>, one: Partial) {
    const place = this.#places[one.node] ?? 0;
    const same = all[place];
    if (same?.node !== one.node) {
      this.#places[one.node] = all.length;
      all.push(one);
      return;
    }
    all[place] = {
      ...one,
      start: Math.min(same.start, one.start),
      latest: Math.max(same.latest, one.latest),
      end: Math.max(same.end, one.end),
    };
  }

  list(all: ReadonlyArray<Partial>) {
    for (const [place, { node }] of all.entries()) this.#places[node] = place;
  }
}

/** Where in a terminal code the text is. */
const Place = {
  out: 0,
  word: 1,
  parameters: 2,
  string: 3,
  escape: 4,
  c1: 5,
  c1InString: 6,
} as const;
type Place = (typeof Place)[keyof typeof Place];

const STRINGS = new Set(Buffer.from("]PX^_"));

const isPrintable = (byte: number) => byte >= 0x20 && byte <= 0x7e;

const placeAfterEscape = (byte: number): Place => {
  if (!isPrintable(byte)) return Place.out;
  if (STRINGS.has(byte)) return Place.string;
  return byte < 0x40 || byte === CSI ? Place.parameters : Place.word;
};

/**
 * Terminals and clients disagree on where a code ends, so this takes the longest: a string, such as
 * a title, up to its end or the end of the line, and any other code up to the end of the word that
 * its last letter is in.
 */
const placeAfter = (place: Place, byte: number): Place => {
  const isInString = place === Place.string || place === Place.c1InString;
  if (byte === ESCAPE) return Place.escape;
  if (byte === C1) return isInString ? Place.c1InString : Place.c1;
  if (byte === BELL) return Place.word;
  if (place === Place.escape) return placeAfterEscape(byte);
  // Each C1 control stands for ESC and the character 64 before it.
  if (place >= Place.c1 && byte >= 0x80 && byte < 0xa0) return placeAfterEscape(byte - 0x40);
  if (isInString) return Place.string;
  if (place === Place.c1 || !isPrintable(byte)) return Place.out;
  if (place === Place.word) return byte === 0x20 ? Place.out : Place.word;
  return byte < 0x40 ? Place.parameters : Place.word;
};

/** Where `one` starts when the text goes up to `to`: not too far back, or `Infinity`. */
const startOf = ({ start, latest }: Partial, to: number) =>
  to - start <= SPREAD ? start : to - latest <= SPREAD ? latest : Infinity;

/** In order, with those that overlap as one. */
export const joined = (spans: ReadonlyArray<Span>) => {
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
  /** The most bytes of a text that a pattern can start in without being over. */
  readonly reach: number;
  readonly #window: number;
  readonly #shifts: Uint8Array;
  /** The pairs that a pattern starts with. */
  readonly #firsts: Uint8Array;
  readonly trie: Trie;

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
    this.reach = Math.max(0, longest - 1);
    this.#window = window;
    this.#shifts = new Uint8Array(this.isEmpty ? 0 : PAIRS).fill(window - 1);
    this.#firsts = new Uint8Array(this.#shifts.length);
    this.trie = new Trie(total);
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
    const { flags, root } = this.trie;
    let node = root;
    for (let at = from; at < to; at += 1) {
      flags[node] = (flags[node] ?? 0) | (at - from < quiet ? QUIET : WAITS);
      node = this.trie.child(node, bytes[at] ?? 0, true);
    }
    flags[node] = (flags[node] ?? 0) | END;
  }

  /** Where the longest pattern at `start` ends, or `start` without one. */
  #matchAt(text: Uint8Array, start: number) {
    const { flags, root } = this.trie;
    let end = start;
    let node = root;
    for (let at = start; at < text.length; at += 1) {
      node = this.trie.child(node, text[at] ?? 0);
      if (node === FREE) return end;
      if (((flags[node] ?? 0) & END) !== 0) end = at + 1;
    }
    return end;
  }

  /** Every pattern in `text` that no code interrupts. */
  search(text: Uint8Array) {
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
    return spans;
  }

  /** The patterns that start in `text` from `from` on, and are not over at `stop`. */
  startsIn(text: Uint8Array, from: number, stop: number) {
    const all: Array<{ readonly node: number; readonly start: number }> = [];
    for (let start = Math.max(0, from, stop - this.reach); start < stop; start += 1) {
      const pair = (text[start] ?? 0) * 256 + (text[start + 1] ?? 0);
      if (start + 1 < stop && this.#firsts[pair] === 0) continue;
      let node = this.trie.root;
      for (let at = start; at < stop && node !== FREE; at += 1) {
        node = this.trie.child(node, text[at] ?? 0);
      }
      if (node !== FREE) all.push({ node, start });
    }
    return all;
  }
}

/**
 * Finds the patterns in a stream, codes between their bytes or not. It goes over each byte once. The
 * partial matches it follows are limited, so that no secret and no output can block the node: past
 * the limit, it hides the rest of the line. Places count from the start of the stream.
 */
export class Scanner {
  readonly #matcher: Matcher;
  /** The last bytes, in which a pattern can start. */
  #before: Uint8Array = new Uint8Array();
  #at: number;
  #code: number;
  #place: Place = Place.out;
  /** What a code interrupted: it can go on at any byte of the code, or right after it. */
  #parked: Array<Partial> = [];
  /** What went on after a code, and needs the very next byte. */
  #running: Array<Partial> = [];
  #isHiding = false;
  #steps = MOST_STEPS;
  #counted: number;

  constructor(matcher: Matcher, at = 0) {
    this.#matcher = matcher;
    this.#at = at;
    this.#code = at;
    this.#counted = at;
  }

  /** The matches that end in `bytes`, and what the end of `bytes` leaves open. */
  push(bytes: Uint8Array) {
    const text = this.#before.length === 0 ? bytes : Buffer.concat([this.#before, bytes]);
    const base = this.#at - this.#before.length;
    const spans = this.#matcher
      .search(text)
      .map(({ start, end }): Span => ({ start: base + start, end: base + end }));
    const nextOf = (byte: number, from: number) => {
      const at = text.indexOf(byte, from);
      return at === -1 ? text.length : at;
    };
    let escape = -1;
    let c1 = -1;
    for (let at = this.#before.length; at < text.length; at += 1) {
      if (this.#isHiding) {
        const end = nextOf(NEWLINE, at);
        spans.push({ start: base + at, end: base + end });
        at = end;
      } else if (this.#parked.length === 0 && this.#running.length === 0) {
        if (escape < at) escape = nextOf(ESCAPE, at);
        if (c1 < at) c1 = nextOf(C1, at);
        at = Math.min(escape, c1);
        this.#place = Place.out;
      }
      if (at < text.length) this.#step(text, at, base, spans);
    }
    this.#at += bytes.length;
    const partials = this.#startsAt(text, text.length, base);
    for (const one of [...this.#parked, ...this.#running]) {
      const start = startOf(one, this.#at);
      if (start !== Infinity) partials.push({ ...one, start });
    }
    this.#before = text.slice(Math.max(0, text.length - this.#matcher.reach));
    const { flags } = this.#matcher.trie;
    return {
      spans,
      open: partials.filter(({ node }) => ((flags[node] ?? 0) & (QUIET | WAITS)) !== 0),
      wait: this.#waitOf(partials, this.#at),
    };
  }

  /** From where on the text up to `to` has to wait for what follows it. */
  #waitOf(partials: ReadonlyArray<Partial>, to: number) {
    const { flags } = this.#matcher.trie;
    return partials.reduce(
      (first, one) =>
        ((flags[one.node] ?? 0) & WAITS) === 0 ? first : Math.min(first, startOf(one, to)),
      to,
    );
  }

  #startsAt(text: Uint8Array, stop: number, base: number) {
    if (this.#isHiding) return [];
    const end = base + stop;
    return this.#matcher.startsIn(text, this.#code - base, stop).map(({ node, start }): Partial => {
      const from = base + start;
      return { node, start: from, latest: from, end, length: stop - start };
    });
  }

  #step(text: Uint8Array, index: number, base: number, spans: Array<Span>) {
    const byte = text[index] ?? 0;
    const at = base + index;
    if (byte === NEWLINE) {
      // No pattern and no code has a line break.
      this.#isHiding = false;
      this.#forget();
      return;
    }
    if (byte === ESCAPE || byte === C1) {
      const { trie } = this.#matcher;
      trie.list(this.#parked);
      for (const one of this.#startsAt(text, index, base)) trie.keep(this.#parked, one);
      for (const one of this.#running) trie.keep(this.#parked, one);
      this.#running = [];
      this.#code = at;
    }
    const steps = this.#parked.length + this.#running.length;
    this.#steps = Math.min(MOST_STEPS, this.#steps + STEPS * (at - this.#counted)) - steps;
    this.#counted = at;
    if (this.#steps < 0) {
      const all = [...this.#parked, ...this.#running, ...this.#startsAt(text, index, base)];
      const start = this.#waitOf(all, at);
      spans.push({ start, end: at + 1 });
      this.#steps = 0;
      this.#forget();
      this.#isHiding = true;
      return;
    }
    const next: Array<Partial> = [];
    const first = Math.min(
      this.#advance(this.#parked, next, byte, at),
      this.#advance(this.#running, next, byte, at),
    );
    if (first < at) spans.push({ start: first, end: at + 1 });
    this.#running = next;
    this.#place = placeAfter(this.#place, byte);
    const [oldest] = this.#parked;
    if (this.#place === Place.out) this.#parked = [];
    else if (oldest !== undefined && startOf(oldest, at + 1) === Infinity) {
      this.#parked = this.#parked.filter((one) => startOf(one, at + 1) !== Infinity);
    }
  }

  /** Adds what `byte` lets go on to `next`. Returns where the first of those starts that it completes. */
  #advance(from: ReadonlyArray<Partial>, next: Array<Partial>, byte: number, at: number) {
    const { trie } = this.#matcher;
    let first = Infinity;
    for (const one of from) {
      const node = trie.child(one.node, byte);
      const start = node === FREE ? Infinity : startOf(one, at + 1);
      if (start === Infinity) continue;
      trie.keep(next, { node, start, latest: one.latest, end: at + 1, length: one.length + 1 });
      if (((trie.flags[node] ?? 0) & END) !== 0) first = Math.min(first, start);
    }
    return first;
  }

  #forget() {
    this.#parked = [];
    this.#running = [];
    this.#place = Place.out;
  }
}
