import * as Arr from "effect/Array";

import { type Pattern, sizeOf } from "./SecretMatcher.ts";

export const MARKER = "[alloco_secret]";
const MIN_CHARS = 6;
const MIN_DIFFERENT = 3;
/** Longer lines match in pieces of this size, so output is never held back for longer ones. */
const PIECE = 64;
/** What the patterns of one container may add up to: at most 21 bytes of memory for each of these. */
const MAX_BYTES = 336 * 1024;

const encoder = new TextEncoder();

const PEM_BOUNDARY = /^-----[A-Z ]+-----$/u;

const isVaried = (line: string) => {
  const seen = new Set<string>();
  for (const char of line) if (seen.add(char).size === MIN_DIFFERENT) return true;
  return false;
};

const linesOf = (value: string) =>
  Arr.filter(
    Arr.map(value.toWellFormed().split("\n"), (line) => line.trim()),
    (line) =>
      line.length >= MIN_CHARS &&
      isVaried(line) &&
      !MARKER.includes(line) &&
      !PEM_BOUNDARY.test(line),
  );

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

type Pieces = Omit<Pattern, "bytes">;
const WHOLE: Pieces = { piece: PIECE, step: PIECE };
/** Programs wrap base64 at any place, so its pieces overlap: enough of it always has a whole one. */
const wrapped = (line: string): Pieces =>
  encoder.encode(line).length < 24 ? { piece: 8, step: 4 } : { piece: 12, step: 6 };

type Round = readonly [
  forms: (line: string) => ReadonlyArray<string>,
  pieces: (line: string) => Pieces,
];
const PLAIN: Round = [(line) => [line], () => WHOLE];
/** Each is done for all secrets before the next, the shortest secret first. */
const ROUNDS: ReadonlyArray<Round> = [
  PLAIN,
  [(line) => [...urlEncoded(line), ...jsonEscaped(line)], () => WHOLE],
  [base64, wrapped],
];

/** The patterns of `lines` that are not `known`, as far as there is room. */
const packed = (
  lines: ReadonlyArray<string>,
  [forms, pieces]: Round,
  known: ReadonlyMap<string, Pattern>,
  room: number,
) => {
  const added = new Map<string, Pattern>();
  let size = 0;
  for (const line of lines) {
    for (const text of forms(line)) {
      if (known.has(text) || added.has(text)) continue;
      const pattern = { bytes: encoder.encode(text), ...pieces(line) };
      if (size + sizeOf(pattern) > room) return { added, size, isWhole: false };
      size += sizeOf(pattern);
      added.set(text, pattern);
    }
  }
  return { added, size, isWhole: true };
};

/** `cut` has the values that there is no room to look for in every form. */
export const ofAll = (values: Iterable<string>) => {
  const secrets = Arr.map(
    Arr.fromIterable(values).toSorted((a, b) => a.length - b.length),
    (value) => ({ value, lines: linesOf(value) }),
  );
  const patterns = new Map<string, Pattern>();
  let room = MAX_BYTES;
  let whole = secrets.length;
  for (const round of ROUNDS) {
    for (const [index, { lines }] of secrets.slice(0, whole).entries()) {
      const { added, size, isWhole } = packed(lines, round, patterns, room);
      if (!isWhole) whole = index;
      // Some of a secret as it is helps. Some of its other forms only takes room from the next round.
      if (!isWhole && round !== PLAIN) break;
      for (const [text, pattern] of added) patterns.set(text, pattern);
      room -= size;
      if (!isWhole) break;
    }
  }
  const cut = new Set(Arr.map(secrets.slice(whole), ({ value }) => value));
  return { patterns: [...patterns.values()], cut };
};

/**
 * Why output can show one of `values`, which all go to one server or build: `short` ones would also
 * hide ordinary text, and `long` ones are not looked for in every form.
 */
export const gapsIn = (values: ReadonlyArray<string>) => {
  const { cut } = ofAll(values);
  return (value: string) =>
    linesOf(value).length === 0 ? "short" : cut.has(value) ? "long" : undefined;
};
