import type { SearchQuery } from "@codemirror/search";
import type { EditorState } from "@codemirror/state";

/** Caps match counting to keep search responsive on large (2 MiB) files. */
const MATCH_LIMIT = 99;

export interface MatchCount {
  readonly total: number;
  readonly current: number | null;
  readonly more: boolean;
}

export const countMatches = (
  state: EditorState,
  query: SearchQuery,
  limit = MATCH_LIMIT,
): MatchCount => {
  const { from, to } = state.selection.main;
  const cursor = query.getCursor(state);
  let total = 0;
  let current: number | null = null;
  for (let next = cursor.next(); next.done !== true; next = cursor.next()) {
    if (total === limit) return { total, current, more: true };
    total += 1;
    if (next.value.from === from && next.value.to === to) current = total;
  }
  return { total, current, more: false };
};

export const formatMatches = ({ total, current, more }: MatchCount) => {
  if (total === 0) return "No matches";
  return `${current ?? "?"} / ${total}${more ? "+" : ""}`;
};

export const seedOf = (state: EditorState) => {
  const { from, to } = state.selection.main;
  if (from === to || to - from > 200) return null;
  const text = state.sliceDoc(from, to);
  return text.includes("\n") ? null : text;
};

export const firstMatchFrom = (state: EditorState, query: SearchQuery, from: number) => {
  if (!query.valid) return null;
  const start = Math.min(Math.max(from, 0), state.doc.length);
  const after = query.getCursor(state, start).next();
  if (after.done !== true) return after.value;
  const top = query.getCursor(state, 0, start).next();
  return top.done === true ? null : top.value;
};

export type FindAction =
  | "next"
  | "previous"
  | "close"
  | "select"
  | "toggleReplace"
  | "toggleCase"
  | "toggleRegexp"
  | "replace"
  | "replaceAll";

interface Keystroke {
  readonly key: string;
  readonly code: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}

const stepOf = (event: Keystroke): FindAction => (event.shiftKey ? "previous" : "next");

export const findKeyAction = (event: Keystroke, field: "find" | "replace"): FindAction | null => {
  const mod = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();
  if (event.key === "Escape") return "close";
  if (event.key === "Enter") {
    if (field === "find") return stepOf(event);
    return mod ? "replaceAll" : "replace";
  }
  if (event.key === "F3" || (mod && key === "g")) return stepOf(event);
  if (mod && (key === "h" || (event.altKey && event.code === "KeyF"))) return "toggleReplace";
  if (mod && key === "f") return "select";
  if (!event.altKey || mod) return null;
  if (event.code === "KeyC") return "toggleCase";
  return event.code === "KeyR" ? "toggleRegexp" : null;
};
