import { Bytes } from "@alloco/contract";

export const PAGE_BYTES = 256 * Bytes.KiB;
const MAX_WINDOW_CHARS = 4 * Bytes.MiB;
export const SNIFF_BYTES = 8 * Bytes.KiB;

const NEWLINE = 0x0a;
const RETURN = 0x0d;
const MAX_CONTINUATION = 3;
const ESCAPE = String.fromCodePoint(0x1b);
const ESCAPES = new RegExp(`${ESCAPE}\\[[0-?]*[ -/]*[@-~]`, "gu");

export type ByteSpan = { readonly from: number; readonly to: number } | { readonly last: number };

export interface FileRange {
  readonly bytes: Uint8Array;
  readonly start: number;
  readonly size: number;
}

export interface FilePage {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly lines: number;
}

export const looksBinary = (bytes: Uint8Array) => bytes.subarray(0, SNIFF_BYTES).includes(0);

const isContinuation = (byte: number | undefined) => byte !== undefined && (byte & 0xc0) === 0x80;

export const characterStart = (bytes: Uint8Array, at: number) => {
  let index = at;
  while (index < bytes.length && isContinuation(bytes[index])) {
    if (index - at === MAX_CONTINUATION) return at;
    index += 1;
  }
  return index;
};

export const wholeCharactersEnd = (bytes: Uint8Array) => {
  let start = bytes.length - 1;
  while (start > 0 && isContinuation(bytes[start]) && bytes.length - start <= MAX_CONTINUATION)
    start -= 1;
  const lead = bytes[start] ?? 0;
  const length = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return start < 0 || bytes.length - start >= length ? bytes.length : start;
};

const charactersEnd = (bytes: Uint8Array) => {
  const end = wholeCharactersEnd(bytes) || bytes.length;
  return end > 1 && bytes[end - 1] === RETURN ? end - 1 : end;
};

const pageHead = (bytes: Uint8Array, before: number) => {
  const newline = bytes.indexOf(NEWLINE);
  return newline >= 0 && newline < before && newline + 1 < bytes.length
    ? newline + 1
    : characterStart(bytes, 0);
};

const pageTail = (bytes: Uint8Array, after: number) => {
  const newline = bytes.lastIndexOf(NEWLINE);
  return newline + 1 > after ? newline + 1 : charactersEnd(bytes);
};

export const decodePageText = (bytes: Uint8Array) =>
  new TextDecoder()
    .decode(bytes)
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replaceAll(ESCAPES, "");

export const countLineBreaks = (text: string) => {
  let count = 0;
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) count += 1;
  return count;
};

export const pageOf = (
  { bytes, start, size }: FileRange,
  { keep = 0, wholeStart = false }: { readonly keep?: number; readonly wholeStart?: boolean } = {},
): FilePage => {
  const head = start === 0 || wholeStart ? 0 : pageHead(bytes, keep === 0 ? bytes.length : keep);
  const tail = start + bytes.length >= size ? bytes.length : Math.max(head, pageTail(bytes, keep));
  const text = decodePageText(bytes.subarray(head, tail));
  return { start: start + head, end: start + tail, text, lines: countLineBreaks(text) };
};

export const spanAround = (target: number, size: number): ByteSpan => {
  const from = Math.max(0, Math.min(target - PAGE_BYTES / 2, size - PAGE_BYTES));
  return { from, to: Math.min(size, from + PAGE_BYTES) };
};

export const pagesOver = (pages: ReadonlyArray<FilePage>, side: "start" | "end") => {
  let total = pages.reduce((sum, page) => sum + page.text.length, 0);
  let count = 0;
  for (const page of side === "start" ? pages : pages.toReversed()) {
    if (total <= MAX_WINDOW_CHARS || count === pages.length - 1) break;
    total -= page.text.length;
    count += 1;
  }
  return count;
};
