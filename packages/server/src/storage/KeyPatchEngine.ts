/**
 * Pure format-preserving scalar key patches for properties, INI, YAML, and JSON files.
 * Unpatchable keys or edits that fail independent-parser verification return as warnings.
 */
import * as Result from "effect/Result";

import type { Codec, Format, ReadOutcome, Scalar } from "./patch/Codec.ts";
import * as Ini from "./patch/Ini.ts";
import * as Json from "./patch/Json.ts";
import * as Properties from "./patch/Properties.ts";
import { verified } from "./patch/Verify.ts";
import * as Yaml from "./patch/Yaml.ts";

export interface PatchEntry {
  readonly key: string;
  readonly value: Scalar;
}

export interface PatchWarning {
  readonly key: string;
  readonly reason: string;
}

export interface PatchOutcome {
  readonly text: string;
  readonly applied: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<PatchWarning>;
}

const CODECS: Readonly<Record<Format, Codec>> = {
  properties: Properties.codec,
  ini: Ini.codec,
  yaml: Yaml.codec,
  json: Json.codec,
};

export const patch = (
  format: Format,
  text: string,
  entries: ReadonlyArray<PatchEntry>,
): PatchOutcome => {
  const codec = CODECS[format];
  let current = text;
  const applied: Array<string> = [];
  const warnings: Array<PatchWarning> = [];
  for (const entry of entries) {
    const next = Result.flatMap(codec.set(current, entry.key, entry.value), (after) =>
      verified(format, codec, entry.key, entry.value, current, after),
    );
    if (Result.isFailure(next)) {
      warnings.push({ key: entry.key, reason: next.failure });
      continue;
    }
    current = next.success;
    applied.push(entry.key);
  }
  return { text: current, applied, warnings };
};

export const read = (format: Format, text: string, key: string): ReadOutcome =>
  CODECS[format].get(text, key);
