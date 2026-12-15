/**
 * Per-unit console composer state (in-memory only so command drafts and history stay isolated
 * across server switches without writing potentially sensitive commands to browser storage),
 * history recall helpers, and quick-fill chips for reliably identified game recipes.
 */
import { useSyncExternalStore } from "react";

import type { Schemas } from "../api/client.ts";

export interface ComposerEntry {
  readonly draft: string;
  readonly sent: ReadonlyArray<string>;
}

const EMPTY_ENTRY: ComposerEntry = { draft: "", sent: [] };

const MAX_UNITS = 20;
const MAX_HISTORY = 50;

const entries = new Map<string, ComposerEntry>();
const changes = new EventTarget();

const notify = () => changes.dispatchEvent(new Event("change"));
const subscribe = (listener: () => void) => {
  changes.addEventListener("change", listener);
  return () => changes.removeEventListener("change", listener);
};

const readEntry = (unit: string): ComposerEntry => entries.get(unit) ?? EMPTY_ENTRY;

const writeEntry = (unit: string, next: ComposerEntry) => {
  entries.delete(unit);
  if (next.draft !== "" || next.sent.length > 0) {
    entries.set(unit, next);
    for (const oldest of entries.keys()) {
      if (entries.size <= MAX_UNITS) break;
      entries.delete(oldest);
    }
  }
  notify();
};

export const setComposerDraft = (unit: string, draft: string) => {
  const prev = readEntry(unit);
  if (prev.draft === draft) return;
  writeEntry(unit, { ...prev, draft });
};

export const recordComposerSent = (unit: string, line: string) => {
  const prev = readEntry(unit);
  writeEntry(unit, { draft: "", sent: [...prev.sent.slice(-(MAX_HISTORY - 1)), line] });
};

export const resetComposerStore = () => {
  entries.clear();
  notify();
};

export const useComposerState = (unit: string): ComposerEntry =>
  useSyncExternalStore(
    subscribe,
    () => readEntry(unit),
    () => EMPTY_ENTRY,
  );

export interface RecallResult {
  readonly recall: number | null;
  readonly command: string;
  readonly stashed: string;
}

/**
 * Steps backward (`step < 0`) or forward (`step > 0`) through sent commands, preserving the
 * unsent draft while browsing history so stepping back to the newest slot restores it.
 */
export const recallStep = (
  sent: ReadonlyArray<string>,
  recall: number | null,
  draft: string,
  stashed: string,
  step: number,
): RecallResult | null => {
  if (sent.length === 0) return null;
  if (recall === null && step > 0) return null;
  const saved = recall === null ? draft : stashed;
  const current = recall ?? sent.length;
  const next = Math.min(Math.max(current + step, 0), sent.length);
  if (next === current) return null;
  return next === sent.length
    ? { recall: null, command: saved, stashed: "" }
    : { recall: next, command: sent[next] ?? "", stashed: saved };
};

export interface CommandChip {
  readonly label: string;
  readonly insert: string;
}

const NO_CHIPS: ReadonlyArray<CommandChip> = [];

/** Shipped recipes whose console commands are reliably known; chips only fill the draft, never send. */
const RECIPE_CHIPS: Readonly<Record<string, ReadonlyArray<CommandChip>>> = {
  mindustry: [
    { label: "status", insert: "status" },
    { label: "save", insert: "save" },
    { label: "say", insert: "say " },
  ],
  paper: [
    { label: "list", insert: "list" },
    { label: "tps", insert: "tps" },
    { label: "say", insert: "say " },
  ],
};

/** Returns quick-fill chips only when a game unit matches a known shipped recipe slug. */
export const chipsForRecipe = (
  unit: Pick<Schemas["Unit"], "kind" | "recipeId">,
  recipes: ReadonlyArray<Pick<Schemas["Recipe"], "id" | "slug">> | undefined,
): ReadonlyArray<CommandChip> => {
  if (unit.kind !== "game" || unit.recipeId === null || recipes === undefined) return NO_CHIPS;
  const recipe = recipes.find((each) => each.id === unit.recipeId);
  if (recipe === undefined) return NO_CHIPS;
  return RECIPE_CHIPS[recipe.slug] ?? NO_CHIPS;
};
