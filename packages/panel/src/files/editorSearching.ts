import * as CodemirrorSearch from "@codemirror/search";
import * as CodemirrorState from "@codemirror/state";
import * as CodemirrorView from "@codemirror/view";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";

import { scanMatches, searchQueryOf } from "./codeEditorSearch.ts";
import type { EditorFind, EditorMatches } from "./editorProtocol.ts";

/** A longer document is searched once it stops changing, not on every key. */
const LARGE_DOC_CHARS = 256 * 1024;
const SEARCH_PAUSE_MS = 150;

/** Marks a selection made by a search, which has already counted its matches. */
const counted = CodemirrorState.Annotation.define<boolean>();

const reveal = (from: number, to: number) =>
  CodemirrorView.EditorView.scrollIntoView(CodemirrorState.EditorSelection.range(from, to), {
    y: "center",
    x: "nearest",
  });

/** Runs an action after a pause, or at once for a pause of 0, in place of the one still waiting. */
type Later = (pause: number, action: () => void) => void;

export const makeLater = Effect.map(
  FiberHandle.makeRuntime<never>(),
  (pause): Later =>
    (wait, action) => {
      if (wait === 0) {
        pause(Effect.void);
        action();
      } else pause(Effect.delay(Effect.sync(action), wait));
    },
);

export const selectedText = (state: CodemirrorState.EditorState) => {
  const { from, to } = state.selection.main;
  const text = to - from > 200 ? "" : state.sliceDoc(from, to);
  return text.includes("\n") ? "" : text;
};

/** Finding text in an editor whose find bar is the panel's own. */
export class EditorSearching {
  #anchor = 0;
  readonly #later: Later;
  readonly #onMatches: (matches: EditorMatches) => void;
  readonly extensions: CodemirrorState.Extension;

  constructor(options: {
    readonly later: Later;
    readonly onMatches: (matches: EditorMatches) => void;
    readonly onAsk: (search: string) => void;
  }) {
    this.#later = options.later;
    this.#onMatches = options.onMatches;
    this.extensions = [
      CodemirrorSearch.search({
        createPanel: () => ({ dom: document.createElement("div"), top: true }),
        scrollToMatch: (range) => reveal(range.from, range.to),
      }),
      CodemirrorView.keymap.of([
        {
          key: "Mod-f",
          run: ({ state }) => {
            options.onAsk(selectedText(state));
            return true;
          },
        },
        { key: "F3", run: CodemirrorSearch.findNext, shift: CodemirrorSearch.findPrevious },
        { key: "Mod-g", run: CodemirrorSearch.findNext, shift: CodemirrorSearch.findPrevious },
      ]),
      CodemirrorView.EditorView.updateListener.of((update) => this.#updated(update)),
    ];
  }

  #updated({
    view,
    state,
    changes,
    docChanged,
    selectionSet,
    transactions,
  }: CodemirrorView.ViewUpdate) {
    if (docChanged) this.#anchor = changes.mapPos(this.#anchor);
    if (
      CodemirrorSearch.searchPanelOpen(state) &&
      (docChanged || selectionSet) &&
      !transactions.some((each) => each.annotation(counted) === true)
    )
      this.#search(view, null);
  }

  /** Counts the matches and, given a place, selects the one at or after it. */
  #search(view: CodemirrorView.EditorView, from: (() => number) | null) {
    this.#later(view.state.doc.length < LARGE_DOC_CHARS ? 0 : SEARCH_PAUSE_MS, () => {
      const { state } = view;
      const query = CodemirrorSearch.getSearchQuery(state);
      const { matches, match } = scanMatches(state, query, from === null ? null : from());
      this.#onMatches(matches);
      if (match !== null)
        view.dispatch({
          selection: CodemirrorState.EditorSelection.single(match.from, match.to),
          effects: reveal(match.from, match.to),
          userEvent: "select.search",
          annotations: counted.of(true),
        });
    });
  }

  show(view: CodemirrorView.EditorView, find: EditorFind | null, shown: EditorFind | null) {
    if (find === null) {
      this.stop();
      if (shown === null) return;
      CodemirrorSearch.closeSearchPanel(view);
      view.focus();
      return;
    }
    if (shown === null) {
      this.#anchor = view.state.selection.main.from;
      CodemirrorSearch.openSearchPanel(view);
    }
    view.dispatch({ effects: CodemirrorSearch.setSearchQuery.of(searchQueryOf(find)) });
    const sameSearch =
      shown === null ||
      (shown.search === find.search &&
        shown.caseSensitive === find.caseSensitive &&
        shown.regexp === find.regexp);
    if (shown === null || !sameSearch) this.#search(view, sameSearch ? null : () => this.#anchor);
  }

  stop() {
    this.#later(0, () => undefined);
  }
}
