import * as CodemirrorSearch from "@codemirror/search";
import type * as CodemirrorState from "@codemirror/state";

import type { EditorFind, EditorMatches } from "./editorProtocol.ts";

const MATCH_LIMIT = 99;

export const searchQueryOf = ({ search, replace, caseSensitive, regexp }: EditorFind) =>
  new CodemirrorSearch.SearchQuery({ search, replace, caseSensitive, regexp });

interface Match {
  readonly from: number;
  readonly to: number;
}

interface Hit extends Match {
  /** `null` past the limit of what is counted. */
  readonly index: number | null;
}

/**
 * Counts the matches and, given `from`, finds the first one at or after it, or else the first of
 * all. One pass, because a search without a match reads the whole document.
 */
export const scanMatches = (
  state: CodemirrorState.EditorState,
  query: CodemirrorSearch.SearchQuery,
  from: number | null,
): { readonly matches: EditorMatches; readonly match: Match | null } => {
  if (!query.valid) {
    const invalid = query.search !== "";
    return { matches: { total: 0, current: null, more: false, invalid }, match: null };
  }
  const selected = state.selection.main;
  const cursor = query.getCursor(state);
  let total = 0;
  let current: number | null = null;
  let more = false;
  let first: Hit | null = null;
  let after: Hit | null = null;
  for (let next = cursor.next(); next.done !== true; next = cursor.next()) {
    const { from: start, to } = next.value;
    const counted = total < MATCH_LIMIT;
    if (counted) {
      total += 1;
      if (start === selected.from && to === selected.to) current = total;
    } else more = true;
    const hit: Hit = { from: start, to, index: counted ? total : null };
    first ??= hit;
    if (from !== null && after === null && start >= from) after = hit;
    if (more && (from === null || after !== null)) break;
  }
  const match = after ?? first;
  return from === null || match === null
    ? { matches: { total, current, more, invalid: false }, match: null }
    : { matches: { total, current: match.index, more, invalid: false }, match };
};
