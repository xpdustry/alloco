import * as Arr from "effect/Array";

import { type Pattern, sizeOf } from "./SecretMatcher.ts";

export const MARKER = "[alloco_secret]";
const MIN_CHARS = 6;
const MIN_DIFFERENT = 3;
/** Longer lines match in pieces of this size, so output is never held back for longer ones. */
const PIECE = 64;
/** What the patterns of one container may add up to: at most 15 bytes of memory for each of these. */
const MAX_BYTES = 336 * 1024;

const encoder = new TextEncoder();

const PEM_BOUNDARY = /^-----[A-Z ]+-----$/u;

const linesOf = (value: string) =>
  Arr.filter(
    Arr.map(value.toWellFormed().split("\n"), (line) => line.trim()),
    (line) =>
      line.length >= MIN_CHARS &&
      new Set(line).size >= MIN_DIFFERENT &&
      !MARKER.includes(line) &&
      !PEM_BOUNDARY.test(line),
  );

/** Whether a value can be masked. A short or repetitive one would also hide ordinary text. */
export const isMaskable = (value: string) => linesOf(value).length > 0;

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
    new URLSearchParams([["", text]]).toString().slice(1),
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
 * The characters of `text` in base64 that do not depend on what is around them, for each of the
 * three places in a group where they can start.
 */
const base64 = (text: string) =>
  Arr.flatMap([0, 1, 2], (before) => {
    const bytes = encoder.encode(text);
    const all = Buffer.concat([new Uint8Array(before), bytes]).toString("base64");
    const own = all.slice(
      Math.ceil((before * 8) / 6),
      Math.floor(((before + bytes.length) * 8) / 6),
    );
    return [own, own.replaceAll("+", "-").replaceAll("/", "_")];
  });

/** `isWhole` is false when there are too many secrets to look for in every form. */
export const ofAll = (values: Iterable<string>) => {
  const lines = [...new Set(Arr.flatMap(Arr.fromIterable(values), linesOf))].toSorted(
    (a, b) => a.length - b.length,
  );
  const patterns: Array<Pattern> = [];
  let bytes = 0;
  const add = (texts: ReadonlyArray<string>, piece: number, step: number) =>
    [...new Set(texts)].every((text) => {
      const pattern = { bytes: encoder.encode(text), piece, step };
      bytes += sizeOf(pattern);
      if (bytes <= MAX_BYTES) patterns.push(pattern);
      return bytes <= MAX_BYTES;
    });
  const isWhole =
    add(lines, PIECE, PIECE) &&
    lines.every(
      (line) =>
        add(
          [...urlEncoded(line), ...jsonEscaped(line)].filter((text) => text !== line),
          PIECE,
          PIECE,
        ) &&
        // Programs wrap base64 at any place: 11 characters of it always have a whole piece.
        add(base64(line), 8, 4),
    );
  return { patterns, isWhole };
};
