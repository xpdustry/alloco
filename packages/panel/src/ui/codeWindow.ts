/**
 * Lets an editor show a window of a file too large to hold: its owner swaps and extends the text,
 * and numbers its lines from where the window starts in the file.
 */
import {
  Annotation,
  EditorSelection,
  StateEffect,
  StateField,
  Transaction,
  type ChangeSpec,
} from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";

/** Marks a change the owner made to the text: it is not sent back as an edit. */
export const external = Annotation.define<boolean>();

const setFirstLine = StateEffect.define<number | null>();

/** The file's line number of the document's first line; `null` while unknown. */
const firstLine = StateField.define<number | null>({
  create: () => 1,
  update: (value, transaction) => {
    for (const effect of transaction.effects) if (effect.is(setFirstLine)) return effect.value;
    return value;
  },
});

/** Line numbers counted from the window's first line, blank while that is unknown. */
export const numberedLines = [
  firstLine,
  lineNumbers({
    formatNumber: (line, state) => {
      const first = state.field(firstLine, false);
      if (first === undefined) return String(line);
      return first === null ? "" : String(first + line - 1);
    },
  }),
];

/** What the owner of a window does to the editor showing it. */
export interface CodeWindow {
  /**
   * Shows `text` instead, numbered from `firstLine`, and scrolls position `at` to `y`; `select`
   * is selected (a search hit), else the cursor goes to `at`.
   */
  readonly replace: (
    text: string,
    options: {
      readonly firstLine: number | null;
      readonly at: number;
      readonly y: "start" | "center" | "end";
      readonly select?: { readonly from: number; readonly to: number } | undefined;
    },
  ) => void;
  /**
   * Adds `text` at one end and drops `drop` characters from the other. What is on screen stays
   * where it is: a page put above it does not push it down.
   */
  readonly extend: (
    side: "start" | "end",
    text: string,
    drop: number,
    firstLine: number | null,
  ) => void;
  /** Scrolls to the start or end of the text. */
  readonly reveal: (side: "start" | "end") => void;
  /** The document position at the top of the view, and its line in the document (1-based). */
  readonly top: () => { readonly pos: number; readonly line: number };
  /** The element that scrolls, for the owner to watch. */
  readonly scroller: HTMLElement;
}

/** Window changes are not typing: no history to undo them, nothing sent back. */
const quiet = [external.of(true), Transaction.addToHistory.of(false)];

export const windowOf = (view: EditorView): CodeWindow => ({
  replace: (text, { firstLine: first, at, y, select }) => {
    const pos = Math.min(at, text.length);
    const range =
      select === undefined
        ? EditorSelection.cursor(pos)
        : EditorSelection.range(select.from, Math.min(select.to, text.length));
    // The whole match in sight, sideways too: a long line scrolls to it, not just to its start.
    const scroll = () => EditorView.scrollIntoView(range, { y, x: "nearest" });
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
      selection: range,
      effects: [setFirstLine.of(first), scroll()],
      annotations: quiet,
    });
    // Line heights are only measured once drawn: scroll again on the next frame, then they are.
    requestAnimationFrame(() => {
      if (view.state.doc.length >= range.to) view.dispatch({ effects: scroll() });
    });
  },
  extend: (side, text, drop, first) => {
    const { length } = view.state.doc;
    const changes: ChangeSpec[] =
      side === "start"
        ? [
            { from: 0, insert: text },
            { from: length - drop, to: length },
          ]
        : [
            { from: length, insert: text },
            { from: 0, to: drop },
          ];
    const set = view.state.changes(changes);
    // Hold the line at the top of the view where it is, as `scrollSnapshot` would; but mapped
    // after text put before it, also when it is the very first line, which a snapshot keeps at 0.
    const { scrollTop } = view.scrollDOM;
    const anchor = view.lineBlockAtHeight(scrollTop);
    const offset = scrollTop - anchor.top;
    const held = set.mapPos(anchor.from, 1);
    view.dispatch({ changes: set, effects: setFirstLine.of(first), annotations: quiet });
    view.scrollDOM.scrollTop = view.lineBlockAt(held).top + offset;
  },
  reveal: (side) => {
    const pos = side === "start" ? 0 : view.state.doc.length;
    view.dispatch({
      selection: EditorSelection.cursor(pos),
      effects: EditorView.scrollIntoView(pos, { y: side }),
    });
  },
  top: () => {
    const pos = view.lineBlockAtHeight(view.scrollDOM.scrollTop).from;
    return { pos, line: view.state.doc.lineAt(pos).number };
  },
  scroller: view.scrollDOM,
});
