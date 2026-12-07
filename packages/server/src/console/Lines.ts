/** Decodes a byte stream into bounded UTF-8 lines, stripping terminal control sequences except SGR colors (`Terminal.keepStyles`). */
import { Terminal } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

export const MAX_LINE_CHARS = 8192;

export interface Framer {
  readonly push: (chunk: Uint8Array) => ReadonlyArray<string>;
  readonly flush: () => ReadonlyArray<string>;
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

// Avoid splitting a UTF-16 surrogate pair at `MAX_LINE_CHARS`.
const cutAt = (text: string) =>
  isHighSurrogate(text.charCodeAt(MAX_LINE_CHARS - 1)) ? MAX_LINE_CHARS - 1 : MAX_LINE_CHARS;

const withoutCr = (line: string) => (Str.endsWith("\r")(line) ? line.slice(0, -1) : line);

export const framer = (): Framer => {
  const decoder = new TextDecoder("utf-8");
  let pending = "";

  const drain = (text: string): ReadonlyArray<string> => {
    const lines: Array<string> = [];
    const parts = Str.split(text, "\n");
    pending = parts.pop() ?? "";
    for (const part of parts) lines.push(...pieces(withoutCr(part)));
    while (pending.length > MAX_LINE_CHARS) {
      const cut = cutAt(pending);
      lines.push(pending.slice(0, cut));
      pending = pending.slice(cut);
    }
    return lines;
  };

  return {
    push: (chunk) => drain(pending + decoder.decode(chunk, { stream: true })),
    flush: () => {
      const rest = drain(`${pending}${decoder.decode()}`);
      const last = pending;
      pending = "";
      return last.length === 0 ? rest : [...rest, Terminal.keepStyles(withoutCr(last))];
    },
  };
};

const pieces = (line: string): ReadonlyArray<string> => {
  if (line.length <= MAX_LINE_CHARS) return [Terminal.keepStyles(line)];
  const cut = cutAt(line);
  return Arr.prepend(pieces(line.slice(cut)), line.slice(0, cut));
};
