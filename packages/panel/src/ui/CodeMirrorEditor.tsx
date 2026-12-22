import {
  defaultKeymap,
  history,
  historyKeymap,
  indentLess,
  indentMore,
  indentWithTab,
  redo,
  redoDepth,
  undo,
  undoDepth,
} from "@codemirror/commands";
import { bracketMatching, indentOnInput } from "@codemirror/language";
import {
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  highlightSelectionMatches,
  openSearchPanel,
  replaceAll,
  replaceNext,
  search,
  SearchQuery,
  setSearchQuery,
} from "@codemirror/search";
import {
  Annotation,
  Compartment,
  EditorSelection,
  EditorState,
  RangeSetBuilder,
  type Extension,
} from "@codemirror/state";
import {
  Decoration,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  type ViewUpdate,
} from "@codemirror/view";
import { useEffect, useEffectEvent, useImperativeHandle, useRef, useState, type Ref } from "react";

import { CodeFindBar, NO_FIND, type Find } from "./CodeFindBar.tsx";
import { languageOf } from "./codeLanguages.ts";
import { formatMatches, scanMatches, seedOf, type FindAction } from "./codeSearch.ts";
import { placeholdersOf } from "./codeTemplates.ts";
import { adoptEditorStyles, codeTheme } from "./codeTheme.ts";
import { external, numberedLines, windowOf, type CodeWindow } from "./codeWindow.ts";
import { echoed, emit } from "./echoes.ts";
import { onKeyboardFrame } from "./viewport.ts";

/** What a toolbar outside the editor can ask of it. */
export interface CodeHandle {
  readonly find: () => void;
  readonly focus: () => void;
  readonly insert: (text: string) => void;
  /** Writes `text` as if a keyboard had. */
  readonly type: (text: string) => void;
  readonly undo: () => void;
  readonly redo: () => void;
  readonly indent: () => void;
  readonly outdent: () => void;
}

/** Whether there is an edit to take back, or one to do again. */
export interface EditSteps {
  readonly undo: boolean;
  readonly redo: boolean;
}

const stepsOf = (state: EditorState): EditSteps => ({
  undo: undoDepth(state) > 0,
  redo: redoDepth(state) > 0,
});

const changesSteps = ({ startState, state }: ViewUpdate) => {
  const [before, after] = [stepsOf(startState), stepsOf(state)];
  return before.undo !== after.undo || before.redo !== after.redo;
};

interface Props {
  readonly id?: string | undefined;
  readonly describedBy?: string | undefined;
  readonly label: string;
  readonly text: string;
  readonly readOnly: boolean;
  readonly templated: boolean;
  readonly wrap: boolean;
  readonly ref?: Ref<CodeHandle> | undefined;
  readonly filename?: string | undefined;
  /** Changes when the owner did not take what the box sent: the box goes back to `text`. */
  readonly revision?: number | undefined;
  readonly onChange: (text: string) => void;
  /** The editor showing a window of a larger file, once mounted; `null` once gone. */
  readonly onWindow: (window: CodeWindow | null) => void;
  readonly onSteps?: ((steps: EditSteps) => void) | undefined;
}

/** A document this long is searched once typing pauses, not on every key. */
const LARGE_DOC_CHARS = 256 * 1024;
const SEARCH_PAUSE_MS = 150;

/** Marks the selection a search made: its count is already known. */
const counted = Annotation.define<boolean>();

interface Status {
  readonly text: string;
  readonly invalid: boolean;
}

/** The one span that differs between two texts, so the cursor outside it stays put. */
const changeOf = (from: string, to: string) => {
  let start = 0;
  while (start < from.length && start < to.length && from[start] === to[start]) start += 1;
  let end = 0;
  while (
    end < from.length - start &&
    end < to.length - start &&
    from[from.length - 1 - end] === to[to.length - 1 - end]
  )
    end += 1;
  return { from: start, to: from.length - end, insert: to.slice(start, to.length - end) };
};

type Command = "find" | "replace" | "next" | "previous" | "close";

interface Hooks {
  readonly command: (command: Command) => boolean;
  readonly updated: (update: ViewUpdate) => void;
}

const language = new Compartment();
const templates = new Compartment();
const access = new Compartment();
const wrapping = new Compartment();
const attributes = new Compartment();

const variable = Decoration.mark({ class: "cm-templateVariable" });
// The outer mark keeps a placeholder together even when YAML splits it into several tokens.
const templateVariables = EditorView.outerDecorations.of((view) => {
  const marks = new RangeSetBuilder<Decoration>();
  for (const { from, to } of view.visibleRanges) {
    const text = view.state.doc.sliceString(from, to);
    for (const placeholder of placeholdersOf(text)) {
      marks.add(from + placeholder.from, from + placeholder.to, variable);
    }
  }
  return marks.finish();
});

/** Keeps read-only editors focusable (tabindex) so selection, copy, and Ctrl+F still work. */
const accessOf = (readOnly: boolean): Extension =>
  readOnly
    ? [
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.contentAttributes.of({ tabindex: "0" }),
      ]
    : [highlightActiveLine(), highlightActiveLineGutter()];

const attributesOf = ({ id, describedBy, label }: Pick<Props, "id" | "describedBy" | "label">) =>
  EditorView.contentAttributes.of({
    "aria-label": label,
    ...(id === undefined ? {} : { id }),
    ...(describedBy === undefined ? {} : { "aria-describedby": describedBy }),
  });

const queryOf = (find: Find) =>
  new SearchQuery({
    search: find.search,
    replace: find.replace,
    caseSensitive: find.caseSensitive,
    regexp: find.regexp,
  });

const reveal = (from: number, to = from) =>
  EditorView.scrollIntoView(EditorSelection.range(from, to), {
    yMargin:
      (window.visualViewport?.height ?? document.documentElement.clientHeight) < 480 ? 4 : 64,
  });

const handleOf = (current: () => EditorView | null, find: () => void): CodeHandle => {
  const run = (command: (editor: EditorView) => unknown) => () => {
    const editor = current();
    if (editor !== null) command(editor);
  };
  const put = (userEvent: string) => (text: string) =>
    run((editor) => {
      if (editor.state.readOnly) return;
      editor.dispatch({ ...editor.state.replaceSelection(text), scrollIntoView: true, userEvent });
    })();
  return {
    find,
    focus: run((editor) => editor.focus()),
    insert: put("input.insert"),
    type: put("input.type"),
    undo: run(undo),
    redo: run(redo),
    indent: run(indentMore),
    outdent: run(indentLess),
  };
};

/** The search a find bar opens on: the selected text, read as literal text, never a pattern. */
const openedFind = (
  find: Find,
  state: EditorState,
  { replacing }: { replacing: boolean },
): Find => ({
  ...find,
  search: (find.regexp ? null : seedOf(state)) ?? find.search,
  replacing,
});

/** Runs `run` now on a short text, or once typing pauses on a long one. */
const whenPaused = (
  editor: EditorView | null,
  pause: { current: ReturnType<typeof setTimeout> | undefined },
  run: () => void,
) => {
  clearTimeout(pause.current);
  if ((editor?.state.doc.length ?? 0) < LARGE_DOC_CHARS) run();
  else pause.current = setTimeout(run, SEARCH_PAUSE_MS);
};

/**
 * Counts the matches of `find` and, given an anchor, selects the one at or after it: one pass
 * over the text.
 */
const searchIn = (
  editor: EditorView | null,
  find: Find,
  /** `false`: count only, the selection left as it is. */
  anchor: number | false,
  show: (status: Status | null) => void,
) => {
  if (editor === null) return;
  if (find.search === "") return show(null);
  const query = queryOf(find);
  if (!query.valid) return show({ text: "Invalid", invalid: true });
  const scan = scanMatches(editor.state, query, anchor === false ? null : anchor);
  show({ text: formatMatches(scan.count), invalid: false });
  if (scan.match === null) return;
  editor.dispatch({
    selection: EditorSelection.single(scan.match.from, scan.match.to),
    effects: reveal(scan.match.from, scan.match.to),
    userEvent: "select.search",
    annotations: counted.of(true),
  });
};

/** Whether an update may change what the search counts: not the selection it made itself. */
const recounts = (update: ViewUpdate) =>
  !update.transactions.some((each) => each.annotation(counted)) &&
  (update.docChanged ||
    update.selectionSet ||
    getSearchQuery(update.state) !== getSearchQuery(update.startState));

/**
 * Where the page scrolls the editor (phones), the screen's header and the find bar stick to the top
 * of the scroll area: reveal the caret and matches below them, not under them. An editor that scrolls
 * its own text has them above it, and may keep room at its foot for what the first change brings.
 */
const betweenBars = EditorView.scrollMargins.of((view) => {
  const host = view.dom.parentElement;
  if (host === null) return null;
  if (view.scrollDOM.scrollHeight > view.scrollDOM.clientHeight + 1)
    return { bottom: Number.parseFloat(getComputedStyle(host).scrollMarginBottom) || 0 };
  const bar = host.parentElement?.querySelector<HTMLElement>(":scope > [role=search]");
  const stuck = bar && getComputedStyle(bar).position === "sticky" ? bar.offsetHeight : 0;
  // The host's own margin resolves the header's height, a calc(), to pixels.
  const top = stuck + (Number.parseFloat(getComputedStyle(host).scrollMarginTop) || 0);
  return top === 0 ? null : { top };
});

const baseOf = (hooks: Hooks, inDialog: boolean): Extension => [
  numberedLines,
  highlightSpecialChars(),
  history(),
  drawSelection(),
  dropCursor(),
  indentOnInput(),
  bracketMatching(),
  highlightSelectionMatches(),
  // CodeMirror highlights matches only while its search panel is open; mount it hidden at the top because a hidden bottom panel breaks scroll-to-match.
  search({
    createPanel: () => ({ dom: document.createElement("div"), top: true }),
    scrollToMatch: (range) => reveal(range.from, range.to),
  }),
  keymap.of([
    { key: "Mod-f", run: () => hooks.command("find") },
    { key: "Mod-h", mac: "Mod-Alt-f", run: () => hooks.command("replace") },
    // Read-only text has nothing to replace, so the browser keeps its reload.
    { key: "Ctrl-r", run: ({ state }) => !state.readOnly && hooks.command("replace") },
    { key: "F3", run: () => hooks.command("next"), shift: () => hooks.command("previous") },
    { key: "Mod-g", run: () => hooks.command("next"), shift: () => hooks.command("previous") },
    ...defaultKeymap,
    ...historyKeymap,
    ...(inDialog ? [] : [indentWithTab]),
  ]),
  // Stop Escape propagation so closing the find bar does not dismiss an enclosing dialog.
  EditorView.domEventHandlers({
    keydown: (event) => {
      if (event.key !== "Escape" || !hooks.command("close")) return false;
      event.stopPropagation();
      return true;
    },
  }),
  codeTheme,
  betweenBars,
  EditorView.updateListener.of(hooks.updated),
];

const stateOf = (props: Props, hooks: Hooks, parent: HTMLElement) =>
  EditorState.create({
    doc: props.text,
    extensions: [
      baseOf(hooks, parent.closest('[role="dialog"]') !== null),
      language.of(languageOf(props.filename)?.support ?? []),
      templates.of(props.templated ? templateVariables : []),
      access.of(accessOf(props.readOnly)),
      wrapping.of(props.wrap ? EditorView.lineWrapping : []),
      attributes.of(attributesOf(props)),
    ],
  });

export function CodeMirrorEditor(props: Props) {
  const {
    text,
    readOnly,
    label,
    id,
    describedBy,
    filename,
    templated,
    wrap,
    revision,
    onChange,
    onWindow,
    onSteps,
  } = props;
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const emitted = useRef<ReadonlyArray<string>>([]);
  const anchor = useRef(0);
  const [find, setFind] = useState<Find>(NO_FIND);
  const [open, setOpen] = useState(false);
  const [focusKey, setFocusKey] = useState(0);
  const [status, setStatus] = useState<Status | null>(null);
  const pause = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const showQuery = (editor: EditorView, next: Find) =>
    editor.dispatch({ effects: setSearchQuery.of(queryOf(next)) });

  /**
   * Counts the matches of `next` and, when `seek`ing, selects the one at or after the anchor: one
   * pass over the text, once typing pauses in a large one.
   */
  const search = (next: Find, anchorAt: () => number | false) =>
    whenPaused(view.current, pause, () => searchIn(view.current, next, anchorAt(), setStatus));
  const recount = (next: Find) => search(next, () => false);
  const seek = (next: Find) => search(next, () => anchor.current);

  const openFind = (replace: boolean) => {
    const editor = view.current;
    if (editor === null) return;
    const next = openedFind(find, editor.state, {
      replacing: !readOnly && (replace || (open && find.replacing)),
    });
    anchor.current = editor.state.selection.main.from;
    setFind(next);
    setOpen(true);
    setFocusKey((key) => key + 1);
    openSearchPanel(editor);
    showQuery(editor, next);
    recount(next);
  };

  useImperativeHandle(props.ref, () =>
    handleOf(
      () => view.current,
      () => openFind(false),
    ),
  );

  const closeFind = () => {
    clearTimeout(pause.current);
    setOpen(false);
    const editor = view.current;
    if (editor === null) return;
    closeSearchPanel(editor);
    editor.focus();
  };

  const changeFind = (next: Find) => {
    setFind(next);
    const editor = view.current;
    if (editor === null) return;
    showQuery(editor, next);
    if (next.replace !== find.replace && next.search === find.search) return;
    seek(next);
  };

  const act = (action: FindAction) => {
    const editor = view.current;
    if (editor === null) return;
    switch (action) {
      case "next":
        findNext(editor);
        return;
      case "previous":
        findPrevious(editor);
        return;
      case "replace":
        replaceNext(editor);
        return;
      case "replaceAll":
        replaceAll(editor);
        return;
      case "close":
        closeFind();
        return;
      case "select":
        setFocusKey((key) => key + 1);
        return;
      case "toggleReplace":
        setFind({ ...find, replacing: !find.replacing });
        return;
      case "toggleCase":
        changeFind({ ...find, caseSensitive: !find.caseSensitive });
        return;
      case "toggleRegexp":
        changeFind({ ...find, regexp: !find.regexp });
        return;
    }
  };

  const command = useEffectEvent((name: Command) => {
    switch (name) {
      case "find":
      case "replace":
        openFind(name === "replace");
        return true;
      case "next":
      case "previous":
        if (open) act(name);
        else openFind(false);
        return true;
      case "close":
        if (!open) return false;
        closeFind();
        return true;
    }
  });

  const updated = useEffectEvent((update: ViewUpdate) => {
    if (changesSteps(update)) onSteps?.(stepsOf(update.state));
    if (update.docChanged) anchor.current = update.changes.mapPos(anchor.current);
    if (update.docChanged && !update.transactions.some((each) => each.annotation(external))) {
      const next = update.state.doc.toString();
      emitted.current = emit(emitted.current, next);
      onChange(next);
    }
    if (open && recounts(update)) recount(find);
  });

  /** Mounts the view; an owner paging a larger file through it takes it until it is destroyed. */
  const mount = useEffectEvent((parent: HTMLDivElement) => {
    adoptEditorStyles();
    const editor = new EditorView({ parent, state: stateOf(props, { command, updated }, parent) });
    view.current = editor;
    onWindow(windowOf(editor));
    return () => {
      onWindow(null);
      clearTimeout(pause.current);
      view.current = null;
      editor.destroy();
    };
  });

  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- owns the CodeMirror view mounted in this host, destroyed on unmount.
  useEffect(() => {
    const parent = host.current;
    if (parent === null) return;
    return mount(parent);
  }, []);

  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- keep the caret or the current match in view when the phone keyboard resizes the viewport or the frame.
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    let frame = 0;
    const resize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const editor = view.current;
        const range = editor?.state.selection.main;
        if (editor && range && (editor.hasFocus || (open && !range.empty)))
          editor.dispatch({ effects: reveal(range.from, range.to) });
      });
    };
    viewport.addEventListener("resize", resize);
    const unframe = onKeyboardFrame(resize);
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("resize", resize);
      unframe();
    };
  }, [open]);

  const grammar = languageOf(filename);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- switch the grammar of a renamed draft without resetting its undo history. Ignore late loads for old names.
  useEffect(() => {
    const editor = view.current;
    if (editor === null) return;
    editor.dispatch({ effects: language.reconfigure(grammar?.support ?? []) });
    if (grammar === null || grammar.support !== undefined) return;
    let live = true;
    grammar.load().then(
      (support) => {
        if (live) editor.dispatch({ effects: language.reconfigure(support) });
      },
      // Fall back to plain text if the grammar chunk fails to load.
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [grammar]);

  const reload = useEffectEvent((editor: EditorView) => {
    emitted.current = [];
    anchor.current = 0;
    editor.setState(stateOf(props, { command, updated }, editor.dom));
    onSteps?.(stepsOf(editor.state));
    editor.scrollDOM.scrollTo({ top: 0, left: 0 });
    if (!open) return;
    openSearchPanel(editor);
    showQuery(editor, find);
    recount(find);
  });

  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- replaces the view's document when the text changes from outside it, as on a reload from disk.
  useEffect(() => {
    const editor = view.current;
    if (editor === null) return;
    const awaited = echoed(emitted.current, text);
    if (awaited !== null) emitted.current = awaited;
    else if (text !== editor.state.doc.toString()) reload(editor);
  }, [text]);

  const restore = useEffectEvent(() => {
    const editor = view.current;
    const doc = editor?.state.doc.toString();
    if (editor === null || doc === undefined || doc === text) return;
    emitted.current = [];
    editor.dispatch({ changes: changeOf(doc, text), annotations: external.of(true) });
  });

  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- puts back the last text the owner took when it refused what the box sent.
  useEffect(() => {
    if (revision !== undefined) restore();
  }, [revision]);

  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- update editor settings in place to keep the selection and undo history.
  useEffect(() => {
    view.current?.dispatch({
      effects: [
        templates.reconfigure(templated ? templateVariables : []),
        access.reconfigure(accessOf(readOnly)),
        wrapping.reconfigure(wrap ? EditorView.lineWrapping : []),
        attributes.reconfigure(attributesOf({ label, id, describedBy })),
      ],
    });
  }, [readOnly, label, id, describedBy, templated, wrap]);

  return (
    <>
      <div
        ref={host}
        className="min-h-24 flex-1 scroll-mt-screen scroll-mb-(--editor-foot,0px) overflow-hidden"
      />
      {open ? (
        <CodeFindBar
          find={find}
          status={status}
          readOnly={readOnly}
          focusKey={focusKey}
          onFind={changeFind}
          onAction={act}
        />
      ) : null}
    </>
  );
}
