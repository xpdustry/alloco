/** Finds secrets in output, in every form that programs write them in. */
import * as Arr from "effect/Array";

export const MARKER = "[alloco_secret]";
const MIN_CHARS = 6;
const MIN_DIFFERENT = 3;
/** Longer lines match in pieces of this size, so output is never held back for longer ones. */
const PIECE = 64;
/** What the patterns of one container may add up to: each of these bytes is an entry of a map. */
const MAX_BYTES = 336 * 1024;
/** Every text ends with the first bytes of one of many overlapping pieces, so these do not wait. */
const QUIET_BYTES = 4;

const PEM_BOUNDARY = /^-----[A-Z ]+-----$/u;
const NEWLINE = 0x0a;
const ESCAPE = 0x1b;
/** The last byte of the other character that starts a code. */
const CSI = 0x9b;
const encoder = new TextEncoder();

/** The lines of a secret that ordinary text does not have. */
const linesOf = (value: string) =>
  value
    .toWellFormed()
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length >= MIN_CHARS &&
        new Set(line).size >= MIN_DIFFERENT &&
        !MARKER.includes(line) &&
        !PEM_BOUNDARY.test(line),
    );

const urlEncoded = (text: string) => {
  const component = encodeURIComponent(text);
  const strict = component.replace(
    /[!'()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return [
    encodeURI(text),
    component,
    strict,
    strict.replaceAll("%2F", "/"),
    new URLSearchParams([["", text]]).toString().slice(1),
  ].flatMap((one) => [one, one.replace(/%[0-9A-F]{2}/gu, (escape) => escape.toLowerCase())]);
};

const unicodeEscape = (char: string) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;

const jsonEscaped = (text: string) => {
  // oxlint-disable-next-line effecttsgo/global-json -- stringify cannot throw on a string.
  const plain = JSON.stringify(text).slice(1, -1);
  return [
    plain,
    plain.replaceAll("/", "\\/"),
    plain.replace(/[<>&\u2028\u2029]/gu, unicodeEscape),
    // oxlint-disable-next-line no-control-regex -- matches everything outside ASCII, control characters included in the range.
    plain.replace(/[^\u0000-\u007f]/g, unicodeEscape),
  ];
};

/**
 * The characters of `text` in base64 that do not depend on what is around them, for each of the
 * three places in a group where they can start.
 */
const base64 = (text: string) =>
  Arr.flatMap([0, 1, 2], (before) => {
    const bytes = Buffer.concat([new Uint8Array(before), encoder.encode(text)]);
    const own = bytes
      .toString("base64")
      .slice(Math.ceil((before * 8) / 6), Math.floor((bytes.length * 8) / 6));
    return [own, own.replaceAll("+", "-").replaceAll("/", "_")];
  });

interface Pieces {
  /** Any `size` bytes of a form, starting at a multiple of `step`, are a match of their own. */
  readonly size: number;
  readonly step: number;
}
const WHOLE: Pieces = { size: PIECE, step: PIECE };
/** Programs wrap base64 at any place, so its pieces overlap: enough of it always has a whole one. */
const wrapped = (line: string): Pieces =>
  encoder.encode(line).length < 24 ? { size: 8, step: 4 } : { size: 12, step: 6 };

/** Each is done for all secrets before the next, the shortest secret first. */
const ROUNDS: ReadonlyArray<(line: string) => readonly [Pieces, ReadonlyArray<string>]> = [
  (line) => [WHOLE, [line]],
  (line) => [WHOLE, [...urlEncoded(line), ...jsonEscaped(line)]],
  (line) => [wrapped(line), base64(line)],
];

const piecesOf = (text: string, { size, step }: Pieces) => {
  const bytes = encoder.encode(text);
  const last = Math.max(0, bytes.length - size);
  return Arr.makeBy(1 + Math.ceil(last / step), (index) => {
    const from = Math.min(index * step, last);
    return bytes.subarray(from, from + size);
  });
};

/** What each node of the trie is. `HELD` and `QUIET`: longer pieces go through it. */
const END = 1;
const HELD = 2;
const QUIET = 4;
const ROOT = 0;

interface Span {
  readonly start: number;
  readonly end: number;
}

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

/** What `stripVTControlCharacters` removes, in the bytes of UTF-8. Clients show text without it. */
const CODE =
  // oxlint-disable-next-line no-control-regex -- these characters are what starts and ends a code.
  /(?:\x1b|\xc2\x9b)[[\]()#;?]{0,8}(?:(?:(?:;[-\w/#&.:=?%@~]+)*|[a-zA-Z\d]+(?:;[-\w/#&.:=?%@~]*)*)?(?:\x07|\x1b\\|\xc2\x9c)|(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~])/g;
/** Also one that the end of the text cuts short. */
const CODE_OR_CUT = new RegExp(
  String.raw`(?<cut>\x1b(?:\][-\w/#&.:=?%@~;]*\x1b?|[[()#;?]*[\d;]*)$)|${CODE.source}`,
  "g",
);

/** `text` without its terminal codes, where each byte that is left was, and where a code is cut short. */
export const withoutCodes = (text: Uint8Array, isWhole: boolean) => {
  const bytes = new Uint8Array(text.length);
  const places = new Int32Array(text.length + 1);
  let length = 0;
  let at = 0;
  let codeAt = text.length;
  const keepTo = (end: number) => {
    for (; at < end; at += 1) {
      bytes[length] = text[at] ?? 0;
      places[length] = at;
      length += 1;
    }
  };
  const latin = Buffer.from(text.buffer, text.byteOffset, text.length).toString("latin1");
  for (const { index, 0: code, groups } of latin.matchAll(isWhole ? CODE : CODE_OR_CUT)) {
    keepTo(index);
    at = index + code.length;
    if (groups?.["cut"] !== undefined) codeAt = index;
  }
  keepTo(text.length);
  places[length] = text.length;
  return { bytes: bytes.subarray(0, length), places, codeAt };
};

/**
 * As in Wu and Manber's search, a table of byte pairs says how far the next pattern is at least. A
 * trie then checks what is there.
 */
export class Matcher {
  /** The node after a node and a byte, by `node * 256 + byte`. */
  readonly #next = new Map<number, number>();
  readonly #kinds: Array<number> = [0];
  /** By the last two of `MIN_CHARS` bytes, which every pattern has at least. */
  readonly #shifts = new Uint8Array(65_536).fill(MIN_CHARS - 1);
  #longest = 0;
  /** The values there was no room to look for in every form. */
  readonly cut: ReadonlySet<string>;

  constructor(values: Iterable<string>) {
    const secrets = Array.from(values)
      .toSorted((a, b) => a.length - b.length)
      .map((value) => ({ value, lines: linesOf(value) }));
    const known = new Set<string>();
    let room = MAX_BYTES;
    let whole = secrets.length;
    for (const [round, formsOf] of ROUNDS.entries()) {
      for (const [index, { lines }] of secrets.slice(0, whole).entries()) {
        const forms = new Map(
          lines.flatMap((line) => {
            const [pieces, texts] = formsOf(line);
            return texts.filter((text) => !known.has(text)).map((text) => [text, pieces] as const);
          }),
        );
        let left = room;
        const added = Array.from(forms, ([text, pieces]) => {
          const made = piecesOf(text, pieces);
          left -= made.reduce((total, piece) => total + piece.length, 0);
          return { text, made, overlaps: pieces.step < pieces.size, fits: left >= 0 };
        });
        if (left < 0) whole = index;
        // Some of a secret as it is helps. Some of its other forms only takes room from the next round.
        if (left < 0 && round > 0) break;
        for (const { text, made, overlaps } of added.filter(({ fits }) => fits)) {
          known.add(text);
          for (const piece of made) this.#add(piece, overlaps);
        }
        room = Math.max(0, left);
        if (left < 0) break;
      }
    }
    this.cut = new Set(secrets.slice(whole).map(({ value }) => value));
  }

  get isEmpty() {
    return this.#longest === 0;
  }

  #mark(node: number, kind: number) {
    this.#kinds[node] = (this.#kinds[node] ?? 0) | kind;
  }

  #add(piece: Uint8Array, overlaps: boolean) {
    let node = ROOT;
    for (const [at, byte] of piece.entries()) {
      if (at > 0) this.#mark(node, overlaps && at < QUIET_BYTES ? QUIET : HELD);
      const key = node * 256 + byte;
      const next = this.#next.get(key) ?? this.#kinds.length;
      if (next === this.#kinds.length) this.#kinds.push(0);
      this.#next.set(key, next);
      node = next;
    }
    this.#mark(node, END);
    for (let at = 0; at < MIN_CHARS - 1; at += 1) {
      const pair = (piece[at] ?? 0) * 256 + (piece[at + 1] ?? 0);
      this.#shifts[pair] = Math.min(this.#shifts[pair] ?? 0, MIN_CHARS - 2 - at);
    }
    this.#longest = Math.max(this.#longest, piece.length);
  }

  /** The longest match at `start`, and what the end of `text` leaves unfinished of a longer one. */
  #matchAt(text: Uint8Array, start: number) {
    let node = ROOT;
    let end = start;
    for (let at = start; at < text.length; at += 1) {
      const next = this.#next.get(node * 256 + (text[at] ?? 0));
      if (next === undefined) return { end, unfinished: 0 };
      node = next;
      if (((this.#kinds[node] ?? 0) & END) !== 0) end = at + 1;
    }
    return { end, unfinished: this.#kinds[node] ?? 0 };
  }

  #search(text: Uint8Array, isWhole: boolean) {
    const spans: Array<Span> = [];
    let open = text.length;
    let wait = text.length;
    // No pattern has a line break.
    const tail = Math.max(text.length - this.#longest, text.lastIndexOf(NEWLINE)) + 1;
    for (let start = 0; start <= text.length - MIN_CHARS;) {
      const last = start + MIN_CHARS - 1;
      const shift = this.#shifts[(text[last - 1] ?? 0) * 256 + (text[last] ?? 0)] ?? 0;
      const { end } = shift === 0 ? this.#matchAt(text, start) : { end: start };
      if (end > start) spans.push({ start, end });
      start += Math.max(shift, 1);
    }
    for (let start = Math.max(tail, 0); !isWhole && start < text.length; start += 1) {
      const { unfinished } = this.#matchAt(text, start);
      if ((unfinished & (HELD | QUIET)) !== 0) open = Math.min(open, start);
      if ((unfinished & HELD) !== 0) wait = Math.min(wait, start);
    }
    return { spans: joined(spans), open, wait, rest: text.length - open };
  }

  /**
   * The secrets in `text`, and what its end may begin: `open` is where the first such start is,
   * `wait` where the first is that is worth waiting for, and `rest` how many bytes follow `open`
   * without terminal codes. `codeAt` is where a code starts that the end cuts short. `isWhole`: nothing follows `text`, so its end begins nothing.
   */
  scan(text: Uint8Array, isWhole = false) {
    const raw = this.#search(text, isWhole);
    if (!text.includes(ESCAPE) && !text.includes(CSI)) return { ...raw, codeAt: text.length };
    const { bytes, places, codeAt } = withoutCodes(text, isWhole);
    if (bytes.length === text.length) return { ...raw, codeAt };
    // A code can have a secret inside, such as a link's address, so both count.
    const bare = this.#search(bytes, isWhole);
    const placeOf = (at: number) => places[at] ?? text.length;
    const placed = bare.spans.map(({ start, end }) => ({
      start: placeOf(start),
      end: placeOf(end - 1) + 1,
    }));
    return {
      spans: joined([...raw.spans, ...placed]),
      open: Math.min(raw.open, placeOf(bare.open)),
      wait: Math.min(raw.wait, placeOf(bare.wait)),
      rest: Math.max(raw.rest, bare.rest),
      codeAt,
    };
  }
}

/**
 * Why output can show one of `values`, which all go to one server or build: `short` ones would also
 * hide ordinary text, and `long` ones are not looked for in every form.
 */
export const gapsIn = (values: ReadonlyArray<string>) => {
  const { cut } = new Matcher(values);
  return (value: string) =>
    linesOf(value).length === 0 ? "short" : cut.has(value) ? "long" : undefined;
};
