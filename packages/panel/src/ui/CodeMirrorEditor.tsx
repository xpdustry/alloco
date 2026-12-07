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
import { Compartment, EditorSelection, EditorState, type Extension } from "@codemirror/state";
import {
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
import { useEffect, useEffectEvent, useRef, useState } from "react";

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

interface Props {
  readonly id?: string | undefined;
  readonly describedBy?: string | undefined;
  readonly label: string;
  readonly text: string;
  readonly readOnly: boolean;
  readonly filename?: string | undefined;
  readonly onChange: (text: string) => void;
}

type Command = "find" | "replace" | "next" | "previous" | "close";

interface Hooks {
  readonly command: (command: Command) => boolean;
  readonly updated: (update: ViewUpdate) => void;
}

const language = new Compartment();
const access = new Compartment();
const attributes = new Compartment();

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
  EditorView.scrollIntoView(EditorSelection.range(from, to), { yMargin: 64 });

const baseOf = (hooks: Hooks): Extension => [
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
    indentWithTab,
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

const stateOf = (props: Props, hooks: Hooks) =>
  EditorState.create({
    doc: props.text,
    extensions: [
      baseOf(hooks),
      language.of(languageOf(props.filename)?.support ?? []),
      access.of(accessOf(props.readOnly)),
      attributes.of(attributesOf(props)),
    ],
  });

const loadLanguage = (view: EditorView, filename: string | undefined, live: () => boolean) => {
  const description = languageOf(filename);
  if (description === null || description.support !== undefined) return;
  description.load().then(
    (support) => {
      if (live()) view.dispatch({ effects: language.reconfigure(support) });
    },
    // Fall back to plain text if the grammar chunk fails to load.
    () => undefined,
  );
};

export function CodeMirrorEditor(props: Props) {
  const { text, readOnly, label, id, describedBy, filename, onChange } = props;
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
    if (update.docChanged) {
      anchor.current = update.changes.mapPos(anchor.current);
      const next = update.state.doc.toString();
      emitted.current = emit(emitted.current, next);
      onChange(next);
    }
    const searched = getSearchQuery(update.state) !== getSearchQuery(update.startState);
    if (open && (update.docChanged || update.selectionSet || searched)) setSnapshot(update.state);
  });

  const hooks = useEffectEvent((): Hooks => ({ command, updated }));
  const mount = useEffectEvent((parent: HTMLDivElement, live: () => boolean) => {
    adoptEditorStyles();
    const editor = new EditorView({ parent, state: stateOf(props, hooks()) });
    view.current = editor;
    loadLanguage(editor, filename, live);
    return editor;
  });

  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- owns the CodeMirror view mounted in this host and its grammar's load, destroyed on unmount.
  useEffect(() => {
    const parent = host.current;
    if (parent === null) return;
    let live = true;
    const editor = mount(parent, () => live);
    return () => {
      live = false;
      view.current = null;
      editor.destroy();
    };
  }, []);

  const reload = useEffectEvent((editor: EditorView) => {
    emitted.current = [];
    anchor.current = 0;
    editor.setState(stateOf(props, hooks()));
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

  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- reconfigures the view when it turns read-only or its accessible name changes.
  useEffect(() => {
    view.current?.dispatch({
      effects: [
        access.reconfigure(accessOf(readOnly)),
        attributes.reconfigure(attributesOf({ label, id, describedBy })),
      ],
    });
  }, [readOnly, label, id, describedBy]);

  const query = queryOf(find);
  const status =
    snapshot === null || find.search === ""
      ? null
      : query.valid
        ? { text: formatMatches(countMatches(snapshot, query)), invalid: false }
        : { text: "Invalid", invalid: true };
  return (
    <>
      <div ref={host} className="min-h-0 flex-1" />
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
