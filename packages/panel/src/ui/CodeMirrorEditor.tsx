import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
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
  lineNumbers,
  type ViewUpdate,
} from "@codemirror/view";
import { useEffect, useEffectEvent, useImperativeHandle, useRef, useState, type Ref } from "react";

import { CodeFindBar, NO_FIND, type Find } from "./CodeFindBar.tsx";
import { languageOf } from "./codeLanguages.ts";
import {
  countMatches,
  firstMatchFrom,
  formatMatches,
  seedOf,
  type FindAction,
} from "./codeSearch.ts";
import { adoptEditorStyles, codeTheme } from "./codeTheme.ts";
import { echoed, emit } from "./echoes.ts";

/** What a toolbar outside the editor can ask of it. */
export interface CodeHandle {
  readonly find: () => void;
  readonly focus: () => void;
}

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
}

/** Marks the change that puts back the owner's text: it is not sent again. */
const restoring = Annotation.define<boolean>();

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
// Consume {{{{ as a literal before looking for a name, as in storage/Templates.ts.
// The outer mark keeps a placeholder together even when YAML splits it into several tokens.
const templateVariables = EditorView.outerDecorations.of((view) => {
  const marks = new RangeSetBuilder<Decoration>();
  for (const { from, to } of view.visibleRanges) {
    const text = view.state.doc.sliceString(from, to);
    for (const match of text.matchAll(/\{\{(?:\{\{|\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\})?/gu)) {
      if (match[1] === undefined) continue;
      const start = from + match.index;
      marks.add(start, start + match[0].length, variable);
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

const statusOf = (state: EditorState | null, find: Find) => {
  if (state === null || find.search === "") return null;
  const query = queryOf(find);
  return query.valid
    ? { text: formatMatches(countMatches(state, query)), invalid: false }
    : { text: "Invalid", invalid: true };
};

const reveal = (from: number, to = from) =>
  EditorView.scrollIntoView(EditorSelection.range(from, to), { yMargin: 64 });

const baseOf = (hooks: Hooks, inDialog: boolean): Extension => [
  lineNumbers(),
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
  const { text, readOnly, label, id, describedBy, filename, templated, wrap, revision, onChange } =
    props;
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const emitted = useRef<ReadonlyArray<string>>([]);
  const anchor = useRef(0);
  const [find, setFind] = useState<Find>(NO_FIND);
  const [open, setOpen] = useState(false);
  const [focusKey, setFocusKey] = useState(0);
  const [snapshot, setSnapshot] = useState<EditorState | null>(null);

  const showQuery = (editor: EditorView, next: Find) =>
    editor.dispatch({ effects: setSearchQuery.of(queryOf(next)) });

  const openFind = (replace: boolean) => {
    const editor = view.current;
    if (editor === null) return;
    const next: Find = {
      ...find,
      // Treat selected text as literal search text, never a regex pattern.
      search: (find.regexp ? null : seedOf(editor.state)) ?? find.search,
      replacing: !readOnly && (replace || (open && find.replacing)),
    };
    anchor.current = editor.state.selection.main.from;
    setFind(next);
    setOpen(true);
    setFocusKey((key) => key + 1);
    openSearchPanel(editor);
    showQuery(editor, next);
    setSnapshot(editor.state);
  };

  useImperativeHandle(props.ref, () => ({
    find: () => openFind(false),
    focus: () => view.current?.focus(),
  }));

  const closeFind = () => {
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
    const match = firstMatchFrom(editor.state, queryOf(next), anchor.current);
    if (match === null) return;
    editor.dispatch({
      selection: EditorSelection.single(match.from, match.to),
      effects: reveal(match.from, match.to),
      userEvent: "select.search",
    });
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
    if (update.docChanged) anchor.current = update.changes.mapPos(anchor.current);
    if (update.docChanged && !update.transactions.some((each) => each.annotation(restoring))) {
      const next = update.state.doc.toString();
      emitted.current = emit(emitted.current, next);
      onChange(next);
    }
    const searched = getSearchQuery(update.state) !== getSearchQuery(update.startState);
    if (open && (update.docChanged || update.selectionSet || searched)) setSnapshot(update.state);
  });

  const hooks = useEffectEvent((): Hooks => ({ command, updated }));
  const mount = useEffectEvent((parent: HTMLDivElement) => {
    adoptEditorStyles();
    const editor = new EditorView({ parent, state: stateOf(props, hooks(), parent) });
    view.current = editor;
    return editor;
  });

  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- owns the CodeMirror view mounted in this host, destroyed on unmount.
  useEffect(() => {
    const parent = host.current;
    if (parent === null) return;
    const editor = mount(parent);
    return () => {
      view.current = null;
      editor.destroy();
    };
  }, []);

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
    editor.setState(stateOf(props, hooks(), editor.dom));
    editor.scrollDOM.scrollTo({ top: 0, left: 0 });
    if (!open) return;
    openSearchPanel(editor);
    showQuery(editor, find);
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
    editor.dispatch({ changes: changeOf(doc, text), annotations: restoring.of(true) });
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
      <div ref={host} className="min-h-24 flex-1 overflow-hidden" />
      {open ? (
        <CodeFindBar
          find={find}
          status={statusOf(snapshot, find)}
          readOnly={readOnly}
          focusKey={focusKey}
          onFind={changeFind}
          onAction={act}
        />
      ) : null}
    </>
  );
}
