/** Literal text search over a file streamed from disk, holding one line, or a piece of it, at a time. */
import type { Files } from "@alloco/contract";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Effect from "effect/Effect";
import * as RegExp from "effect/RegExp";
import type * as Stream from "effect/Stream";

const NEWLINE = 0x0a;
/** A NUL among the first bytes marks a binary file, as `grep` and the panel tell them. */
const SNIFF_BYTES = 8192;
/** A longer line is searched in pieces of this size. */
export const PIECE_BYTES = 64 * 1024;
const BEFORE_CHARS = 120;
const EXCERPT_CHARS = 480;
const MAX_CHAR_BYTES = 4;

// oxlint-disable-next-line no-control-regex -- colouring loggers write terminal escapes to their files.
const ESCAPES = /\u001B\[[0-?]*[ -/]*[@-~]/gu;

const shownOf = (text: string) => text.replaceAll(ESCAPES, "");

export interface Options {
  /** Text within one line: a newline in it never matches. */
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly limit: number;
}

const scannerOf = ({ caseSensitive, limit, query }: Options) => {
  const pattern = new globalThis.RegExp(RegExp.escape(query), caseSensitive ? "gu" : "giu");
  const matches: Array<Files.FileSearchMatch> = [];
  let isBinary = false;
  let truncated = false;
  /** The unfinished line, or what is left of it: `offset` is where it starts in the file. */
  let pending = Buffer.alloc(0);
  let offset = 0;
  let line = 1;
  let isMidLine = false;
  let lastMatchEnd = 0;

  const searchPiece = (piece: Buffer, start: number, goesOn: boolean) => {
    const text = piece.toString().replace(/\r?\n$/u, "");
    for (const { 0: hit, index } of text.matchAll(pattern)) {
      const at = start + Buffer.byteLength(text.slice(0, index));
      // Found already, at the end of the piece before.
      if (at < lastMatchEnd) continue;
      if (matches.length === limit) {
        truncated = true;
        return;
      }
      lastMatchEnd = at + Buffer.byteLength(hit);
      const from = Math.max(0, index - BEFORE_CHARS);
      const to = Math.max(index + hit.length, Math.min(text.length, from + EXCERPT_CHARS));
      const before = shownOf(text.slice(from, index).toWellFormed());
      const after = shownOf(text.slice(index + hit.length, to).toWellFormed());
      matches.push({
        line,
        offset: at,
        text: `${before}${hit}${after}`,
        from: before.length,
        to: before.length + hit.length,
        clippedBefore: from > 0 || isMidLine,
        clippedAfter: to < text.length || goesOn,
      });
    }
  };

  /** Searches whole lines. Most hold no match, so they are tried together first. */
  const searchLines = (lines: Buffer) => {
    const hasMatch = lines.toString().search(pattern) !== -1;
    for (let from = 0; from < lines.length && !truncated;) {
      const to = lines.indexOf(NEWLINE, from) + 1;
      if (hasMatch) searchPiece(lines.subarray(from, to), offset + from, false);
      line += 1;
      isMidLine = false;
      from = to;
    }
    offset += lines.length;
  };

  /** Takes the next bytes. Answers whether it needs more. */
  const push = (chunk: Uint8Array) => {
    if (offset + pending.length < SNIFF_BYTES && chunk.subarray(0, SNIFF_BYTES).includes(0)) {
      isBinary = true;
      return false;
    }
    pending = Buffer.concat([pending, chunk]);
    const end = pending.lastIndexOf(NEWLINE) + 1;
    if (end > 0) {
      searchLines(pending.subarray(0, end));
      pending = pending.subarray(end);
    }
    if (pending.length >= PIECE_BYTES) {
      searchPiece(pending, offset, true);
      // What is kept finds a match across the cut. It starts where a character does.
      let cut = pending.length - Math.max(query.length, BEFORE_CHARS) * MAX_CHAR_BYTES;
      while (((pending[cut] ?? 0) & 0xc0) === 0x80) cut += 1;
      pending = pending.subarray(cut);
      offset += cut;
      isMidLine = true;
    }
    return !truncated;
  };

  const finish = () => {
    if (!truncated) searchPiece(pending, offset, false);
    return { isBinary, matches, truncated };
  };
  return { push, finish };
};

export const search = <E, R>(content: Stream.Stream<Uint8Array, E, R>, options: Options) =>
  Effect.suspend(() => {
    const scanner = scannerOf(options);
    return Effect.map(
      Bounded.eachWhile(content, (chunk) => Effect.sync(() => scanner.push(chunk))),
      scanner.finish,
    );
  });
