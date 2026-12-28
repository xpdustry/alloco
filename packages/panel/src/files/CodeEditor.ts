import * as CodemirrorCommands from "@codemirror/commands";
import * as CodemirrorLanguage from "@codemirror/language";
import * as CodemirrorSearch from "@codemirror/search";
import * as CodemirrorState from "@codemirror/state";
import * as CodemirrorView from "@codemirror/view";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Mount } from "effect/ui";

import { watchSize } from "../ui/watchSize.ts";
import { languageOf } from "./codeMirrorLanguages.ts";
import { adoptEditorStyles, codeTheme } from "./codeTheme.ts";
import { EditorArgs, EditorEvent, type EditorStep, type EditorAction } from "./editorProtocol.ts";
import { EditorSearching, makeLater, selectedText } from "./editorSearching.ts";

/**
 * Backslashes only count right before `{{`: a pair is one literal backslash, an odd one left over
 * makes the braces literal. Braces that open no name are skipped whole, as the node refuses them.
 */
const OPENING = /(?<!\\)(?:\\\\)*(?:\\\{\{|\{\{(?:\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}|\{*))/gu;

export interface Placeholder {
  readonly name: string;
  readonly from: number;
  readonly to: number;
}

/** The `{{NAME}}` placeholders the node fills in, without the backslashes before them. */
export const placeholdersOf = (text: string): ReadonlyArray<Placeholder> =>
  [...text.matchAll(OPENING)].flatMap((match) => {
    const name = match[1];
    if (name === undefined) return [];
    return [
      {
        name,
        from: match.index + match[0].indexOf("{{"),
        to: match.index + match[0].length,
      },
    ];
  });

export type Echoes = ReadonlyArray<string>;

export const NO_ECHOES: Echoes = [];

const MOST_ECHOES = 32;

export const awaitEcho = (echoes: Echoes, text: string): Echoes => [
  ...echoes.slice(1 - MOST_ECHOES),
  text,
];

export const takeEcho = (echoes: Echoes, text: string): Echoes | null => {
  const at = echoes.lastIndexOf(text);
  return at < 0 ? null : echoes.slice(at + 1);
};

class PlainText extends Schema.TaggedError<PlainText>()("PlainText", {}) {}

const language = new CodemirrorState.Compartment();
const access = new CodemirrorState.Compartment();
const wrapping = new CodemirrorState.Compartment();
export const fromOwner = CodemirrorState.Annotation.define<boolean>();

const accessOf = (readOnly: boolean) =>
  readOnly
    ? [
        CodemirrorState.EditorState.readOnly.of(true),
        CodemirrorView.EditorView.editable.of(false),
        CodemirrorView.EditorView.contentAttributes.of({ tabindex: "0" }),
      ]
    : [CodemirrorView.highlightActiveLine(), CodemirrorView.highlightActiveLineGutter()];

const wrappingOf = (wrap: boolean) => (wrap ? CodemirrorView.EditorView.lineWrapping : []);

export const readingExtensions = (options: {
  readonly label: string;
  readonly readOnly: boolean;
  readonly wrap: boolean;
}) => [
  CodemirrorView.highlightSpecialChars(),
  CodemirrorView.drawSelection(),
  language.of([]),
  access.of(accessOf(options.readOnly)),
  wrapping.of(wrappingOf(options.wrap)),
  codeTheme,
  CodemirrorView.EditorView.contentAttributes.of({ "aria-label": options.label }),
];

export const setWrapping = (view: CodemirrorView.EditorView, wrap: boolean) =>
  view.dispatch({ effects: wrapping.reconfigure(wrappingOf(wrap)) });

export const loadLanguage = (view: CodemirrorView.EditorView, filename: string) => {
  const description = languageOf(filename);
  if (description === null)
    return Effect.sync(() => view.dispatch({ effects: language.reconfigure([]) }));
  return Effect.tryPromise({
    try: () => description.load(),
    catch: () => PlainText.make(),
  }).pipe(
    Effect.tap((support) =>
      Effect.sync(() => view.dispatch({ effects: language.reconfigure(support) })),
    ),
    Effect.ignore,
  );
};

export { adoptEditorStyles };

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

const typeText = (view: CodemirrorView.EditorView, text: string) => {
  if (!view.state.readOnly)
    view.dispatch({
      ...view.state.replaceSelection(text),
      scrollIntoView: true,
      userEvent: "input.type",
    });
};

const COMMANDS: Readonly<
  Record<Exclude<EditorAction, "type">, (view: CodemirrorView.EditorView) => unknown>
> = {
  undo: CodemirrorCommands.undo,
  redo: CodemirrorCommands.redo,
  indent: CodemirrorCommands.indentMore,
  outdent: CodemirrorCommands.indentLess,
  next: CodemirrorSearch.findNext,
  previous: CodemirrorSearch.findPrevious,
  replace: CodemirrorSearch.replaceNext,
  replaceAll: CodemirrorSearch.replaceAll,
  focus: (view) => view.focus(),
};

export const runStep = (view: CodemirrorView.EditorView, { action, text }: EditorStep) => {
  if (action === "type") typeText(view, text);
  else COMMANDS[action](view);
};

const historyOf = (state: CodemirrorState.EditorState) => ({
  undo: CodemirrorCommands.undoDepth(state) > 0,
  redo: CodemirrorCommands.redoDepth(state) > 0,
});

const variable = CodemirrorView.Decoration.mark({ class: "cm-templateVariable" });

/** The outer mark keeps a placeholder together where YAML splits it into several tokens. */
const templateVariables = CodemirrorView.EditorView.outerDecorations.of((view) => {
  const marks = new CodemirrorState.RangeSetBuilder<CodemirrorView.Decoration>();
  for (const { from, to } of view.visibleRanges)
    for (const placeholder of placeholdersOf(view.state.doc.sliceString(from, to)))
      marks.add(from + placeholder.from, from + placeholder.to, variable);
  return marks.finish();
});

/** On a phone, the screen's header and the find bar stick over the text that the page scrolls. */
const betweenBars = CodemirrorView.EditorView.scrollMargins.of((view) => {
  const host = view.dom.parentElement;
  if (host === null) return null;
  const { scrollMarginBottom, scrollMarginTop } = getComputedStyle(host);
  if (view.scrollDOM.scrollHeight > view.scrollDOM.clientHeight + 1)
    return { bottom: Number.parseFloat(scrollMarginBottom) || 0 };
  const bar = host.parentElement?.querySelector<HTMLElement>(":scope > [role=search]") ?? null;
  const stuck = bar !== null && getComputedStyle(bar).position === "sticky" ? bar.offsetHeight : 0;
  const top = stuck + (Number.parseFloat(scrollMarginTop) || 0);
  return top === 0 ? null : { top };
});

class OpenEditor {
  #shown: EditorArgs;
  #echoes: Echoes = NO_ECHOES;
  readonly #searching: EditorSearching;
  readonly #node: HTMLElement;
  readonly #emit: (event: EditorEvent) => void;
  readonly view: CodemirrorView.EditorView;

  constructor(
    node: HTMLElement,
    args: EditorArgs,
    emit: (event: EditorEvent) => void,
    later: Effect.Success<typeof makeLater>,
  ) {
    this.#searching = new EditorSearching({
      later,
      onMatches: (matches) => emit(EditorEvent.ChangedMatches({ matches })),
      onAsk: (search) => emit(EditorEvent.RequestedFind({ search, replacing: false })),
    });
    this.#node = node;
    this.#shown = args;
    this.#emit = emit;
    adoptEditorStyles();
    this.view = new CodemirrorView.EditorView({
      parent: node,
      state: CodemirrorState.EditorState.create({
        doc: args.text,
        extensions: [
          CodemirrorView.lineNumbers(),
          CodemirrorCommands.history(),
          CodemirrorView.dropCursor(),
          CodemirrorLanguage.indentOnInput(),
          CodemirrorLanguage.bracketMatching(),
          CodemirrorSearch.highlightSelectionMatches(),
          this.#searching.extensions,
          CodemirrorView.keymap.of([
            { key: "Mod-s", run: () => this.#request(EditorEvent.RequestedSave()) },
            {
              key: "Mod-h",
              mac: "Mod-Alt-f",
              run: ({ state }) => this.#requestReplace(state),
            },
            {
              key: "Ctrl-r",
              run: ({ state }) => !state.readOnly && this.#requestReplace(state),
            },
            ...CodemirrorCommands.defaultKeymap,
            ...CodemirrorCommands.historyKeymap,
            ...(node.closest('[role="dialog"]') === null ? [CodemirrorCommands.indentWithTab] : []),
          ]),
          betweenBars,
          args.templated === true ? templateVariables : [],
          readingExtensions({
            label: args.label ?? `Contents of ${args.filename}`,
            readOnly: args.readOnly === true,
            wrap: args.wrap === true,
          }),
          args.describedBy === undefined
            ? []
            : CodemirrorView.EditorView.contentAttributes.of({
                "aria-describedby": args.describedBy,
              }),
          CodemirrorView.EditorView.updateListener.of((update) => this.#updated(update)),
        ],
      }),
    });
    this.#searching.show(this.view, args.find ?? null, null);
  }

  #request(event: EditorEvent) {
    this.#emit(event);
    return true;
  }

  #requestReplace(state: CodemirrorState.EditorState) {
    return this.#request(
      EditorEvent.RequestedFind({ search: selectedText(state), replacing: true }),
    );
  }

  #updated(update: CodemirrorView.ViewUpdate) {
    const own = update.transactions.some((each) => each.annotation(fromOwner) === true);
    if (update.docChanged && !own) {
      const text = update.state.doc.toString();
      this.#echoes = awaitEcho(this.#echoes, text);
      this.#node.dispatchEvent(new CustomEvent("edited", { detail: { text } }));
    }
    const [before, after] = [historyOf(update.startState), historyOf(update.state)];
    if (before.undo !== after.undo || before.redo !== after.redo)
      this.#emit(EditorEvent.ChangedHistory(after));
  }

  close() {
    this.#searching.stop();
    this.view.destroy();
  }

  #followText(text: string) {
    const left = takeEcho(this.#echoes, text);
    this.#echoes = left ?? NO_ECHOES;
    if (left !== null) return;
    const current = this.view.state.doc.toString();
    if (current !== text)
      this.view.dispatch({ changes: changeOf(current, text), annotations: fromOwner.of(true) });
  }

  follow(next: EditorArgs) {
    const shown = this.#shown;
    this.#shown = next;
    if (next.refusals !== shown.refusals) this.#echoes = NO_ECHOES;
    if (next.text !== shown.text || next.refusals !== shown.refusals) this.#followText(next.text);
    if (next.wrap !== shown.wrap) setWrapping(this.view, next.wrap === true);
    if (next.readOnly !== shown.readOnly)
      this.view.dispatch({ effects: access.reconfigure(accessOf(next.readOnly === true)) });
    if (next.find !== undefined && next.find !== shown.find)
      this.#searching.show(this.view, next.find, shown.find ?? null);
    if (next.step !== undefined && next.step !== null && next.step.id !== shown.step?.id)
      runStep(this.view, next.step);
  }

  keepCaretInView() {
    if (this.view.hasFocus || CodemirrorSearch.searchPanelOpen(this.view.state))
      this.view.dispatch({
        effects: CodemirrorView.EditorView.scrollIntoView(this.view.state.selection.main),
      });
  }
}

const editorEvents = (
  node: HTMLElement,
  args: EditorArgs,
  changes: Stream.Stream<EditorArgs>,
): Stream.Stream<EditorEvent> =>
  Stream.callback<EditorEvent>((queue) =>
    Effect.gen(function* () {
      const later = yield* makeLater;
      const editor = yield* Effect.acquireRelease(
        Effect.sync(
          () => new OpenEditor(node, args, (event) => Queue.offerUnsafe(queue, event), later),
        ),
        (opened) => Effect.sync(() => opened.close()),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() => watchSize([node], () => editor.keepCaretInView())),
        (unwatch) => Effect.sync(unwatch),
      );
      const loading = yield* FiberHandle.make();
      const speak = (filename: string) =>
        FiberHandle.run(loading, loadLanguage(editor.view, filename));
      yield* speak(args.filename);
      let { filename } = args;
      yield* changes.pipe(
        Stream.runForEach((next) => {
          editor.follow(next);
          if (next.filename === filename) return Effect.void;
          filename = next.filename;
          return speak(filename);
        }),
        Effect.forkScoped,
      );
    }),
  );

export const FileCodeEditor = Mount.makeStream(
  "FileCodeEditor",
  { args: EditorArgs },
  editorEvents,
);
