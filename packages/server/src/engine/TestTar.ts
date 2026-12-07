import { FileMode } from "@alloco/contract";
import * as Bytes from "effect/Bytes";
import * as Str from "effect/String";

const BLOCK = 512;
const encoder = new TextEncoder();
const DIRECTORY = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: { r: true, x: true },
});
const FILE = FileMode.of({ owner: { r: true, w: true }, group: { r: true }, other: { r: true } });

export interface EntrySpec {
  readonly name: string;
  readonly type?: "file" | "directory";
  readonly content?: string | Uint8Array;
}

const octal = (block: Uint8Array, offset: number, length: number, value: number) =>
  block.set(encoder.encode(Str.padStart(length - 1, "0")(value.toString(8))), offset);

const header = (spec: EntrySpec, size: number) => {
  const block = new Uint8Array(BLOCK);
  const directory = spec.type === "directory";
  block.set(encoder.encode(spec.name), 0);
  octal(block, 100, 8, directory ? DIRECTORY : FILE);
  octal(block, 108, 8, 0);
  octal(block, 116, 8, 0);
  octal(block, 124, 12, size);
  octal(block, 136, 12, 0);
  block.set(encoder.encode(directory ? "5" : "0"), 156);
  block.set(encoder.encode("ustar\u000000"), 257);
  block.fill(32, 148, 156);
  const sum = block.reduce((total, byte) => total + byte, 0);
  block.set(encoder.encode(`${Str.padStart(6, "0")(sum.toString(8))}\u0000 `), 148);
  return block;
};

export const entry = (spec: EntrySpec): Uint8Array => {
  const content =
    typeof spec.content === "string" || spec.content === undefined
      ? encoder.encode(spec.content ?? "")
      : spec.content;
  const padded = new Uint8Array(Math.ceil(content.length / BLOCK) * BLOCK);
  padded.set(content);
  return Bytes.concat([header(spec, content.length), padded]);
};

export const archive = (...parts: ReadonlyArray<Uint8Array>) =>
  Bytes.concat([...parts, new Uint8Array(BLOCK * 2)]);
