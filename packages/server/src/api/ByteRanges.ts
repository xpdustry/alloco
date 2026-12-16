/**
 * RFC 9110 `Range: bytes=…` for one range, which is all a media player or the panel's file viewer
 * asks for. Anything this does not understand (another unit, several ranges, a malformed one) is
 * ignored, as the RFC allows: the whole file is sent instead.
 */
/** `length` bytes from `offset`: what storage streams of a file. */
export interface ByteRange {
  readonly offset: number;
  readonly length: number;
}

export type Asked =
  | { readonly _tag: "whole" }
  | { readonly _tag: "range"; readonly range: ByteRange }
  | { readonly _tag: "unsatisfiable" };

const WHOLE: Asked = { _tag: "whole" };
const UNSATISFIABLE: Asked = { _tag: "unsatisfiable" };
const SPEC = /^bytes=[ \t]*(\d*)-(\d*)[ \t]*$/iu;

const ranged = (first: number, last: number): Asked => ({
  _tag: "range",
  range: { offset: first, length: last - first + 1 },
});

/** What `header` asks of a file of `size` bytes. */
export const ask = (header: string | undefined, size: number): Asked => {
  const match = header === undefined ? null : SPEC.exec(header);
  if (match === null) return WHOLE;
  const [, from = "", to = ""] = match;
  if (from === "") {
    // `-n`: the last n bytes, all of them if the file is shorter.
    if (to === "") return WHOLE;
    const suffix = Number(to);
    if (suffix === 0 || size === 0) return UNSATISFIABLE;
    return ranged(Math.max(0, size - suffix), size - 1);
  }
  const first = Number(from);
  if (to !== "" && Number(to) < first) return WHOLE;
  if (first >= size) return UNSATISFIABLE;
  return ranged(first, to === "" ? size - 1 : Math.min(Number(to), size - 1));
};

/** `Content-Range` for a range sent, or for none when it could not be satisfied. */
export const contentRange = (size: number, range?: ByteRange) =>
  range === undefined
    ? `bytes */${size}`
    : `bytes ${range.offset}-${range.offset + range.length - 1}/${size}`;
