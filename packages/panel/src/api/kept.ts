/**
 * Persists unsaved file editor drafts in sessionStorage per user and file so a 401 re-login does
 * not lose edits. Bounded by file count and size; cleared on save, discard, or sign-out.
 */
import { sessionDrafts, useSessionDraft, type DraftFamily } from "../drafts/sessionDraft.ts";
import type { TextFile } from "./files.ts";
import { isObject } from "./wire.ts";

export interface StoredEditorDraft {
  readonly base: { readonly file: TextFile; readonly version: string };
  readonly text: string;
}

export const MAX_FILES = 8;
/** Character cap (~2 MiB in UTF-16) to stay within the 5 MB sessionStorage budget. */
export const MAX_TEXT = 1024 * 1024;

export const keyOf = (person: string, unit: string, path: string) =>
  JSON.stringify([person, unit, path]);

const isTextFile = (value: unknown): value is TextFile =>
  isObject(value) &&
  value["kind"] === "text" &&
  typeof value["text"] === "string" &&
  typeof value["bom"] === "boolean" &&
  (value["eol"] === "\n" || value["eol"] === "\r\n");

export const parseKept = (value: unknown): StoredEditorDraft | null => {
  if (!isObject(value) || typeof value["text"] !== "string") return null;
  const base = value["base"];
  if (!isObject(base) || typeof base["version"] !== "string" || !isTextFile(base["file"])) {
    return null;
  }
  return { base: { file: base["file"], version: base["version"] }, text: value["text"] };
};

export const keptFamily: DraftFamily<StoredEditorDraft> = {
  family: "editor",
  parse: parseKept,
  keeps: (kept) => kept.text.length <= MAX_TEXT && kept.base.file.text.length <= MAX_TEXT,
  max: MAX_FILES,
};

const keptDrafts = sessionDrafts(keptFamily);

export const forgetKept = () => keptDrafts.clear();

export const useKeptDraft = (person: string | undefined, unit: string, path: string) => {
  const [draft, setDraft] = useSessionDraft(
    keptDrafts,
    person === undefined ? null : keyOf(person, unit, path),
    null,
  );
  return [draft, setDraft] as const;
};
