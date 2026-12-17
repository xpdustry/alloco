import type { SearchQuery } from "@codemirror/search";
import type { EditorState } from "@codemirror/state";

/** Caps match counting to keep search responsive on large (8 MiB) files. */
const MATCH_LIMIT = 99;

export interface MatchCount {
  readonly total: number;
  readonly current: number | null;
  readonly more: boolean;
}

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

export interface Scan {
  readonly count: MatchCount;
  /** The first match at or after `from`, else the first one: what typing a search selects. */
  readonly match: { readonly from: number; readonly to: number } | null;
}

/**
 * Counts matches and, given `from`, finds the one to select, in one pass over the document: a
 * search with no match reads all of it, so it reads it once. Counting stops at `limit`, and the
 * pass stops as soon as both are known.
 */
export const scanMatches = (
  state: EditorState,
  query: SearchQuery,
  from: number | null,
  limit = MATCH_LIMIT,
): Scan => {
  if (!query.valid) return { count: { total: 0, current: null, more: false }, match: null };
  const selected = state.selection.main;
  const cursor = query.getCursor(state);
  let total = 0;
  let current: number | null = null;
  let more = false;
  interface Hit {
    readonly from: number;
    readonly to: number;
    /** Its place among the matches counted, `null` past the limit. */
    readonly index: number | null;
  }
  let first: Hit | null = null;
  let after: Hit | null = null;
  for (let next = cursor.next(); next.done !== true; next = cursor.next()) {
    const { from: start, to } = next.value;
    const counted = total < limit;
    if (counted) {
      total += 1;
      if (start === selected.from && to === selected.to) current = total;
    } else {
      more = true;
    }
    const hit: Hit = { from: start, to, index: counted ? total : null };
    first ??= hit;
    if (from !== null && after === null && start >= from) after = hit;
    if (more && (from === null || after !== null)) break;
  }
  const match = after ?? first;
  if (from === null || match === null) return { count: { total, current, more }, match: null };
  // Selecting the match makes it the current one.
  return {
    count: { total, current: match.index, more },
    match: { from: match.from, to: match.to },
  };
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
  // Ctrl only, unshifted: Cmd+R and the hard reload stay with the browser.
  if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && key === "r")
    return "toggleReplace";
  if (mod && (key === "h" || (event.altKey && event.code === "KeyF"))) return "toggleReplace";
  if (mod && key === "f") return "select";
  if (!event.altKey || mod) return null;
  if (event.code === "KeyC") return "toggleCase";
  return event.code === "KeyR" ? "toggleRegexp" : null;
};
