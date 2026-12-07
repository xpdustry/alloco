import type { Runtime } from "@alloco/contract";
import type * as Result from "effect/Result";

export type Format = Runtime.PatchFormat;

export type Scalar = string | number | boolean;

/** The scalar's text, or `undefined` if the file does not set the key. */
export type ReadOutcome = Result.Result<string | undefined, string>;

export interface Codec {
  readonly set: (text: string, key: string, value: Scalar) => Result.Result<string, string>;
  readonly get: (text: string, key: string) => ReadOutcome;
  /** Parses the file with each dialect a server may use, via an independent parser. */
  readonly readings: (text: string) => Result.Result<ReadonlyArray<unknown>, string>;
  /** Flat formats read to `{ key: text }`; nested formats read to trees addressed by dotted paths. */
  readonly flat: boolean;
}

/** Normalizes scalars to text so drift checks compare values rather than quoting. */
export const scalarText = (value: Scalar) => String(value);
