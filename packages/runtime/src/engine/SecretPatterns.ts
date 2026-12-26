/** The byte sequences that show a secret: its value, its lines, and the ways programs encode them. */
import * as Arr from "effect/Array";

export const MARKER = "[secret]";
export const MIN_CHARS = 6;
const MIN_DIFFERENT = 3;
/** Longer patterns are cut into pieces of this size, so output is never held back for longer ones. */
export const PIECE_BYTES = 64;
/** Encodings of more secrets than this are left out: the patterns of a server stay in memory. */
const MAX_ENCODED_BYTES = 1024 * 1024;

const encoder = new TextEncoder();

/** Whether a value can be masked. A short or repetitive one would also hide ordinary text. */
export const isMaskable = (value: string) => {
  const text = value.trim();
  return text.length >= MIN_CHARS && new Set(text).size >= MIN_DIFFERENT && !MARKER.includes(text);
};

const PEM_BOUNDARY = /^-----[A-Z ]+-----$/u;

const partsOf = (value: string) => [
  value.trim(),
  ...Arr.filter(
    Arr.map(value.split("\n"), (line) => line.trim()),
    (line) => !PEM_BOUNDARY.test(line),
  ),
];

const percent = (char: string) =>
  `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`;

const urlEncoded = (text: string) => {
  const component = encodeURIComponent(text);
  const strict = component.replace(/[!'()*]/gu, percent);
  const uppercase = [
    encodeURI(text),
    component,
    strict,
    strict.replaceAll("%2F", "/"),
    strict.replaceAll("%20", "+"),
  ];
  return Arr.flatMap(uppercase, (one) => [
    one,
    one.replace(/%[0-9A-F]{2}/gu, (escape) => escape.toLowerCase()),
  ]);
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
 * The characters of `bytes` in base64 that do not depend on what is around them, for each of the
 * three places in a group where they can start.
 */
const base64 = (bytes: Uint8Array) =>
  Arr.flatMap([0, 1, 2], (before) => {
    const text = Buffer.concat([new Uint8Array(before), bytes]).toString("base64");
    const from = Math.ceil((before * 8) / 6);
    const to = Math.floor(((before + bytes.length) * 8) / 6);
    const own = text.slice(from, to);
    return [own, own.replaceAll("+", "-").replaceAll("/", "_")];
  });

const piecesOf = (pattern: Uint8Array): ReadonlyArray<Uint8Array> => {
  if (pattern.length <= PIECE_BYTES) return [pattern];
  const pieces: Array<Uint8Array> = [];
  for (let at = 0; at + PIECE_BYTES < pattern.length; at += PIECE_BYTES) {
    pieces.push(pattern.subarray(at, at + PIECE_BYTES));
  }
  return [...pieces, pattern.subarray(pattern.length - PIECE_BYTES)];
};

export const ofAll = (values: Iterable<string>): ReadonlyArray<Uint8Array> => {
  const parts = Arr.filter(
    [...new Set(Arr.flatMap(Arr.fromIterable(values), (value) => partsOf(value.toWellFormed())))],
    isMaskable,
  );
  const texts = new Set(parts);
  let encoded = 0;
  for (const part of parts) {
    for (const text of [
      ...urlEncoded(part),
      ...jsonEscaped(part),
      ...base64(encoder.encode(part)),
    ]) {
      if (texts.has(text) || encoded + text.length > MAX_ENCODED_BYTES) continue;
      encoded += text.length;
      texts.add(text);
    }
  }
  return Arr.flatMap([...texts], (text) => piecesOf(encoder.encode(text)));
};
