import { Ids } from "@alloco/contract";
import * as CodemirrorState from "@codemirror/state";
import * as CodemirrorView from "@codemirror/view";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Mount, UiSchema } from "effect/ui";

import {
  adoptEditorStyles,
  fromOwner,
  loadLanguage,
  readingExtensions,
  runStep,
  setWrapping,
} from "./CodeEditor.ts";
import { EditorFind, EditorMatches, EditorStep } from "./editorProtocol.ts";
import { EditorSearching, makeLater } from "./editorSearching.ts";
import {
  type ByteSpan,
  countLineBreaks,
  decodePageText,
  type FilePage,
  type FileRange,
  looksBinary,
  PAGE_BYTES,
  pageOf,
  pagesOver,
  SNIFF_BYTES,
  spanAround,
} from "./filePages.ts";
import { FileProblem } from "./fileProblem.ts";
import { FileRanges } from "./fileRanges.ts";

const EDGE_SCREENS = 3;
const SCROLL_PAUSE = "150 millis";

export const WindowPlace = Schema.Struct({
  start: Schema.Finite,
  end: Schema.Finite,
  size: Schema.Finite,
  top: Schema.Finite,
  line: Schema.NullOr(Schema.Finite),
});
export type WindowPlace = typeof WindowPlace.Type;

const LargeFileEvent = UiSchema.TaggedEnum({
  Moved: { place: WindowPlace },
  FoundBinary: {},
  ChangedMatches: { matches: EditorMatches },
  RequestedFind: { search: Schema.String },
  Failed: { problem: FileProblem },
});
export type LargeFileEvent = typeof LargeFileEvent.Type;

export const WindowJump = Schema.Struct({
  id: Schema.Finite,
  to: Schema.Union([Schema.Finite, Schema.Literals(["start", "end"])]),
  match: Schema.NullOr(Schema.Struct({ line: Schema.Finite, length: Schema.Finite })),
});
type WindowJump = typeof WindowJump.Type;

const setFirstLine = CodemirrorState.StateEffect.define<number | null>();

const firstLine = CodemirrorState.StateField.define<number | null>({
  create: () => 1,
  update: (value, { effects }) => {
    const set = effects.find((effect) => effect.is(setFirstLine));
    return set?.is(setFirstLine) === true ? set.value : value;
  },
});

const numberedLines = [
  firstLine,
  CodemirrorView.lineNumbers({
    formatNumber: (line, state) => {
      const first = state.field(firstLine, false);
      return first === null || first === undefined ? "" : `${first + line - 1}`;
    },
  }),
];

interface Held {
  readonly pages: ReadonlyArray<FilePage>;
  readonly size: number;
  readonly line: number | null;
}

const lengthOf = (pages: ReadonlyArray<FilePage>) =>
  pages.reduce((sum, { text }) => sum + text.length, 0);

const linesOf = (pages: ReadonlyArray<FilePage>) =>
  pages.reduce((sum, { lines }) => sum + lines, 0);

const jumpSpan = (to: WindowJump["to"], size: number): ByteSpan =>
  to === "end" ? { last: PAGE_BYTES } : spanAround(to === "start" ? 0 : to, size);

class LargeFileView {
  #held: Held;
  readonly view: CodemirrorView.EditorView;

  constructor(
    node: HTMLElement,
    options: {
      readonly path: string;
      readonly size: number;
      readonly wrap: boolean;
      readonly searching: EditorSearching;
    },
  ) {
    adoptEditorStyles();
    this.#held = { pages: [], size: options.size, line: 1 };
    this.view = new CodemirrorView.EditorView({
      parent: node,
      state: CodemirrorState.EditorState.create({
        extensions: [
          numberedLines,
          options.searching.extensions,
          readingExtensions({
            label: `Contents of ${options.path}, read-only`,
            readOnly: true,
            wrap: options.wrap,
          }),
        ],
      }),
    });
  }

  get size() {
    return this.#held.size;
  }

  open(range: FileRange, { to, match }: WindowJump) {
    const { bytes, start, size } = range;
    const into =
      to === "end"
        ? bytes.length
        : to === "start"
          ? 0
          : Math.min(Math.max(0, to - start), bytes.length);
    const page = pageOf(range, { keep: to === "end" ? 0 : into });
    const before =
      to === "end"
        ? page.text
        : decodePageText(bytes.subarray(page.start - start, Math.max(page.start - start, into)));
    const at = Math.min(before.length, page.text.length);
    const counted = match === null ? null : match.line - countLineBreaks(before);
    const line = page.start === 0 ? 1 : counted !== null && counted > 0 ? counted : null;
    this.#held = { pages: [page], size, line };
    const selected =
      match === null
        ? CodemirrorState.EditorSelection.cursor(at)
        : CodemirrorState.EditorSelection.range(at, Math.min(at + match.length, page.text.length));
    const y = to === "end" ? "end" : to === "start" ? "start" : "center";
    const reveal = () => CodemirrorView.EditorView.scrollIntoView(selected, { y, x: "nearest" });
    this.view.dispatch({
      changes: { from: 0, to: this.view.state.doc.length, insert: page.text },
      selection: selected,
      effects: [setFirstLine.of(line), reveal()],
      annotations: fromOwner.of(true),
    });
    const shown = this.#held;
    const revealOnceMeasured = () => {
      if (this.#held === shown) this.view.dispatch({ effects: reveal() });
    };
    requestAnimationFrame(revealOnceMeasured);
  }

  nextSpan(): { readonly side: "start" | "end"; readonly span: ByteSpan } | null {
    const { scrollTop, scrollHeight, clientHeight } = this.view.scrollDOM;
    const edge = clientHeight * EDGE_SCREENS;
    const start = this.#held.pages[0]?.start ?? 0;
    const end = this.#held.pages.at(-1)?.end ?? 0;
    const up = scrollTop < edge && start > 0;
    const down = scrollHeight - scrollTop - clientHeight < edge && end < this.#held.size;
    if (down && (!up || scrollTop > 0))
      return { side: "end", span: { from: end, to: end + PAGE_BYTES } };
    return up
      ? { side: "start", span: { from: Math.max(0, start - PAGE_BYTES), to: start } }
      : null;
  }

  extend(side: "start" | "end", range: FileRange) {
    const { pages, line } = this.#held;
    const added =
      side === "end"
        ? pageOf(range, { wholeStart: true })
        : { ...pageOf({ ...range, size: range.start + range.bytes.length }) };
    const all = side === "end" ? [...pages, added] : [added, ...pages];
    const dropped = pagesOver(all, side === "end" ? "start" : "end");
    const kept = side === "end" ? all.slice(dropped) : all.slice(0, all.length - dropped);
    const gone = side === "end" ? all.slice(0, dropped) : all.slice(all.length - dropped);
    const counted =
      line === null ? null : side === "end" ? line + linesOf(gone) : line - added.lines;
    const first = kept[0]?.start === 0 ? 1 : counted !== null && counted > 0 ? counted : null;
    this.#held = { pages: kept, size: range.size, line: first };
    this.#splice(side, added.text, lengthOf(gone), first);
  }

  #splice(side: "start" | "end", text: string, drop: number, first: number | null) {
    const { view } = this;
    const { length } = view.state.doc;
    const set = view.state.changes(
      side === "start"
        ? [
            { from: 0, insert: text },
            { from: length - drop, to: length },
          ]
        : [
            { from: length, insert: text },
            { from: 0, to: drop },
          ],
    );
    const { scrollTop } = view.scrollDOM;
    const anchor = view.lineBlockAtHeight(scrollTop);
    const held = set.mapPos(anchor.from, 1);
    view.dispatch({
      changes: set,
      effects: setFirstLine.of(first),
      annotations: fromOwner.of(true),
    });
    view.scrollDOM.scrollTop = view.lineBlockAt(held).top + (scrollTop - anchor.top);
  }

  place(): WindowPlace {
    const { pages, size, line } = this.#held;
    const at = this.view.lineBlockAtHeight(this.view.scrollDOM.scrollTop).from;
    let before = 0;
    let top = pages[0]?.start ?? 0;
    for (const { start, end, text } of pages) {
      if (at < before) break;
      top =
        start + Math.round(Math.min(1, (at - before) / Math.max(1, text.length)) * (end - start));
      before += text.length;
    }
    return {
      start: pages[0]?.start ?? 0,
      end: pages.at(-1)?.end ?? 0,
      size,
      top,
      line: line === null ? null : line + this.view.state.doc.lineAt(at).number - 1,
    };
  }
}

const scrollsOf = (scroller: HTMLElement) =>
  Stream.callback<void>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const scrolled = () => Queue.offerUnsafe(queue, undefined);
        scroller.addEventListener("scroll", scrolled, { passive: true });
        scroller.addEventListener("wheel", scrolled, { passive: true });
        return scrolled;
      }),
      (scrolled) =>
        Effect.sync(() => {
          scroller.removeEventListener("scroll", scrolled);
          scroller.removeEventListener("wheel", scrolled);
        }),
    ),
  );

export const LargeFileWindow = Mount.makeStream(
  "LargeFileWindow",
  {
    args: {
      unitId: Ids.UnitId,
      path: Schema.String,
      size: Schema.Finite,
      wrap: Schema.Boolean,
      jump: WindowJump,
      find: Schema.NullOr(EditorFind),
      step: Schema.NullOr(EditorStep),
    },
  },
  (node: HTMLElement, { unitId, path, size, wrap, jump, find, step }, changes) =>
    Stream.callback<LargeFileEvent, never, FileRanges>((queue) =>
      Effect.gen(function* () {
        const ranges = yield* FileRanges;
        const searching = new EditorSearching({
          later: yield* makeLater,
          onMatches: (matches) =>
            Queue.offerUnsafe(queue, LargeFileEvent.ChangedMatches({ matches })),
          onAsk: (search) => Queue.offerUnsafe(queue, LargeFileEvent.RequestedFind({ search })),
        });
        const large = yield* Effect.acquireRelease(
          Effect.sync(() => new LargeFileView(node, { path, size, wrap, searching })),
          ({ view }) =>
            Effect.sync(() => {
              searching.stop();
              view.destroy();
            }),
        );
        const reading = yield* FiberHandle.make();
        const tell = (event: LargeFileEvent) => Queue.offer(queue, event);
        const tellPlace = Effect.suspend(() =>
          tell(LargeFileEvent.Moved({ place: large.place() })),
        );
        const failed = (problem: FileProblem) => tell(LargeFileEvent.Failed({ problem }));

        const readOn: Effect.Effect<void, FileProblem> = Effect.suspend(() => {
          const next = large.nextSpan();
          if (next === null) return Effect.void;
          return ranges.read(unitId, path, next.span).pipe(
            Effect.flatMap((range) =>
              Effect.suspend(() => {
                if (range.bytes.length === 0) return Effect.void;
                large.extend(next.side, range);
                return Effect.andThen(tellPlace, Effect.yieldNow);
              }),
            ),
          );
        });

        const open = (wanted: WindowJump) =>
          ranges.read(unitId, path, jumpSpan(wanted.to, large.size)).pipe(
            Effect.tap((range) => Effect.sync(() => large.open(range, wanted))),
            Effect.andThen(tellPlace),
          );

        const run = (work: Effect.Effect<unknown, FileProblem>, onlyIfMissing: boolean) =>
          FiberHandle.run(reading, Effect.catch(work, failed), { onlyIfMissing });

        const head = yield* Effect.result(ranges.read(unitId, path, { from: 0, to: SNIFF_BYTES }));
        if (head._tag === "Failure") {
          yield* failed(head.failure);
          return;
        }
        if (looksBinary(head.success.bytes)) {
          yield* tell(LargeFileEvent.FoundBinary());
          return;
        }

        yield* run(open(jump), false);
        yield* Effect.forkScoped(loadLanguage(large.view, path));
        yield* scrollsOf(large.view.scrollDOM).pipe(
          Stream.tap(() => tellPlace),
          Stream.debounce(SCROLL_PAUSE),
          Stream.runForEach(() => run(readOn, true)),
          Effect.forkScoped,
        );
        searching.show(large.view, find, null);
        let last = { wrap, jump: jump.id, find, step: step?.id };
        yield* changes.pipe(
          Stream.runForEach((next) =>
            Effect.gen(function* () {
              const before = last;
              last = { wrap: next.wrap, jump: next.jump.id, find: next.find, step: next.step?.id };
              if (next.wrap !== before.wrap) setWrapping(large.view, next.wrap);
              if (next.find !== before.find) searching.show(large.view, next.find, before.find);
              if (next.step !== null && next.step.id !== before.step)
                runStep(large.view, next.step);
              if (next.jump.id !== before.jump) yield* run(open(next.jump), false);
            }),
          ),
          Effect.forkScoped,
        );
      }),
    ),
);
