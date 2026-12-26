import { Bytes, Files, Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Input } from "effect/ui/kit";

import { Button, PlainButton } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { Icon, type IconName } from "../ui/Icons.ts";
import { INPUT } from "../ui/TextField.ts";
import { ToolbarToggle } from "../ui/ToolbarToggle.ts";
import { Viewport } from "../ui/Viewport.ts";
import { EditorFindBar, NO_FIND } from "./EditorFindBar.ts";
import { EditorAction, EditorFind, EditorMatches, EditorStep } from "./editorProtocol.ts";
import { DownloadFiles } from "./fileDownloads.ts";
import { DownloadInstead } from "./FileMediaPreview.ts";
import { FileProblem } from "./fileProblem.ts";
import { SearchFile } from "./filesApi.ts";
import {
  type LargeFileEvent,
  LargeFileWindow,
  WindowJump,
  WindowPlace,
} from "./LargeFileWindow.ts";

const Searched = Schema.Struct({ query: Schema.String, caseSensitive: Schema.Boolean });

const LargeFileMessage = UiSchema.TaggedEnum({
  Moved: { place: WindowPlace },
  FoundBinary: {},
  Failed: { problem: FileProblem },
  UpdatedQuery: { query: Schema.String },
  ToggledCase: {},
  SubmittedSearch: { back: Schema.Boolean },
  Stepped: { by: Schema.Literals([1, -1]) },
  ClickedMatch: { index: Schema.Finite },
  ToggledList: {},
  JumpedTo: { to: WindowJump.fields.to },
  WentTo: { share: Schema.Finite },
  ClickedDownload: {},
  ClickedReplace: {},
  RequestedFind: { search: Schema.String },
  ChangedFind: { find: Schema.NullOr(EditorFind) },
  ChangedMatches: { matches: EditorMatches },
  SteppedFind: { action: EditorAction },
});
type LargeFileMessage = typeof LargeFileMessage.Type;

const openingOf = (path: string) => (/\.log$/iu.test(path) ? "end" : "start");

const describeSpan = (start: number, end: number) => {
  const [from = "", unit] = Bytes.format(start).split(" ");
  const to = Bytes.format(end);
  return unit === to.split(" ")[1] ? `${from}–${to}` : `${Bytes.format(start)}–${to}`;
};

const describeCount = ({ matches, truncated }: Files.FileSearch) => {
  if (matches.length === 0) return "No matches";
  const total = `${matches.length.toLocaleString("en")}${truncated ? "+" : ""}`;
  return `${total} ${matches.length === 1 ? "match" : "matches"}`;
};

/** Characters kept before a match on a narrow screen, so the match stays in sight. */
const NARROW_BEFORE = 16;

const Excerpt = (h: Html.H<LargeFileMessage>, match: Files.FileSearchMatch) => {
  const before = match.text.slice(0, match.from);
  const cut = before.length > NARROW_BEFORE;
  return h.span
    .class("min-w-0 flex-1 truncate font-mono")
    .children(
      h.span.class(cn(cut && "@max-md:hidden")).children(match.clippedBefore ? "…" : "", before),
      cut ? h.span.class("@md:hidden").children("…", before.slice(-NARROW_BEFORE)) : null,
      h.mark
        .class("rounded-sm bg-warning/30 text-foreground")
        .children(match.text.slice(match.from, match.to)),
      match.text.slice(match.to),
      match.clippedAfter ? "…" : "",
    );
};

const MatchRow = (
  h: Html.H<LargeFileMessage>,
  match: Files.FileSearchMatch,
  index: number,
  current: boolean,
) =>
  h.li.key(`${match.offset}`).children(
    PlainButton(h)
      .class(
        "flex w-full items-baseline gap-3 px-3 py-1 text-left focus-ring hover:bg-muted aria-current:bg-accent",
      )
      .attrs({ "aria-current": current ? "true" : undefined })
      .on("click", LargeFileMessage.ClickedMatch({ index }))
      .children(
        h.span
          .class("w-16 shrink-0 text-right text-muted-foreground tabular-nums")
          .children(match.line.toLocaleString("en")),
        Excerpt(h, match),
      ),
  );

const messageOf = (event: LargeFileEvent): LargeFileMessage => {
  switch (event._tag) {
    case "Moved":
      return LargeFileMessage.Moved({ place: event.place });
    case "FoundBinary":
      return LargeFileMessage.FoundBinary();
    case "Failed":
      return LargeFileMessage.Failed({ problem: event.problem });
    case "ChangedMatches":
      return LargeFileMessage.ChangedMatches({ matches: event.matches });
    case "RequestedFind":
      return LargeFileMessage.RequestedFind({ search: event.search });
  }
};

const LargeFileModel = Schema.Struct({
  place: Schema.NullOr(WindowPlace),
  binary: Schema.Boolean,
  problem: Schema.NullOr(FileProblem),
  query: Schema.String,
  caseSensitive: Schema.Boolean,
  searched: Schema.NullOr(Searched),
  current: Schema.NullOr(Schema.Finite),
  listed: Schema.Boolean,
  jump: WindowJump,
  find: Schema.NullOr(EditorFind),
  matches: Schema.NullOr(EditorMatches),
  step: Schema.NullOr(EditorStep),
});
type LargeFileModel = typeof LargeFileModel.Type;

type Search = AsyncResult.AsyncResult<Files.FileSearch, FileProblem>;

const shownMatch = (
  { jump }: LargeFileModel,
  search: Search,
  index: number,
): Partial<LargeFileModel> => {
  const match = AsyncResult.isSuccess(search) ? search.value.matches[index] : undefined;
  if (match === undefined) return {};
  const at = { line: match.line, length: match.to - match.from };
  return { current: index, jump: { id: jump.id + 1, to: match.offset, match: at } };
};

const stepped = (model: LargeFileModel, search: Search, by: 1 | -1): Partial<LargeFileModel> => {
  const total = AsyncResult.isSuccess(search) ? search.value.matches.length : 0;
  if (total === 0) return {};
  const from = model.current ?? (by === 1 ? -1 : total);
  return shownMatch(model, search, (from + by + total) % total);
};

const Tool = (
  h: Html.H<LargeFileMessage>,
  key: string,
  label: string,
  icon: IconName,
  onPress: LargeFileMessage,
  disabled = false,
) =>
  ToolbarToggle(h, {
    key,
    props: { label, icon, disabled },
    onEmit: { Pressed: () => onPress },
  });

const statusOf = (model: LargeFileModel, search: Search) => {
  if (AsyncResult.isFailure(search)) return "Search failed";
  if (!AsyncResult.isSuccess(search)) return "Searching…";
  const count = describeCount(search.value);
  return model.current === null ? count : `${(model.current + 1).toLocaleString("en")} / ${count}`;
};

const SearchBar = (h: Html.H<LargeFileMessage>, model: LargeFileModel, search: Search) => {
  const found = AsyncResult.isSuccess(search) ? search.value : null;
  const none = found === null || found.matches.length === 0;
  const searched = model.searched !== null;
  return h.div
    .key("search")
    .class("flex shrink-0 flex-col border-b")
    .children(
      h.div
        .class("flex flex-wrap items-center gap-1 p-1.5")
        .attrs({ role: "search", "aria-label": "Search the whole file" })
        .children(
          h.form
            .class(
              cn("relative flex min-w-0 flex-1 items-center", searched ? "basis-56" : "basis-40"),
            )
            .on("submit", LargeFileMessage.SubmittedSearch({ back: false }), {
              preventDefault: true,
            })
            .children(
              Icon(
                h,
                "search",
                "pointer-events-none absolute left-2 size-3.5 text-muted-foreground",
              ),
              Input(h, {
                element: h.input
                  .class(
                    cn(
                      INPUT,
                      "h-8 pr-9 pl-7 font-mono text-base placeholder:font-sans pointer-coarse:pr-11 desk:text-xs [&::-webkit-search-cancel-button]:hidden",
                    ),
                  )
                  .attrs({
                    type: "search",
                    "aria-label": "Search the whole file",
                    placeholder: "Search whole file",
                    autocomplete: "off",
                    spellcheck: "false",
                    maxlength: "1024",
                  })
                  .on(
                    "keydown",
                    ({ key, shift }) =>
                      key === "Enter"
                        ? LargeFileMessage.SubmittedSearch({ back: shift })
                        : undefined,
                    { preventDefault: true },
                  ),
                props: { value: model.query },
                onUpdate: ({ value }) => LargeFileMessage.UpdatedQuery({ query: value }),
              }),
              h.span.class("absolute right-1").children(
                ToolbarToggle(h, {
                  key: "case",
                  props: {
                    label: "Match case",
                    icon: "caseSensitive",
                    iconClass: "size-4",
                    pressed: model.caseSensitive,
                    className:
                      "size-7 text-muted-foreground aria-pressed:bg-accent aria-pressed:text-foreground",
                  },
                  onEmit: { Pressed: () => LargeFileMessage.ToggledCase() },
                }),
              ),
            ),
          searched
            ? h.div
                .key("steps")
                .class("flex items-center gap-0.5")
                .children(
                  h.span
                    .class("px-1 text-xs whitespace-nowrap text-muted-foreground tabular-nums")
                    .attr("role", "status")
                    .children(statusOf(model, search)),
                  Tool(
                    h,
                    "previous",
                    "Previous match",
                    "arrowUp",
                    LargeFileMessage.Stepped({ by: -1 }),
                    none,
                  ),
                  Tool(
                    h,
                    "next",
                    "Next match",
                    "arrowDown",
                    LargeFileMessage.Stepped({ by: 1 }),
                    none,
                  ),
                  Tool(
                    h,
                    "list",
                    model.listed ? "Hide matches" : "Show matches",
                    "list",
                    LargeFileMessage.ToggledList(),
                    none,
                  ),
                )
            : null,
          h.div
            .key("edges")
            .class("ml-auto flex items-center gap-0.5")
            .children(
              Tool(
                h,
                "start",
                "Go to start",
                "chevronsUp",
                LargeFileMessage.JumpedTo({ to: "start" }),
              ),
              Tool(h, "end", "Go to end", "chevronsDown", LargeFileMessage.JumpedTo({ to: "end" })),
            ),
        ),
      AsyncResult.isFailure(search)
        ? h.div
            .key("search-problem")
            .class("m-1.5 mt-0")
            .children(ProblemBanner(h, { error: search.cause }))
        : null,
      found === null || none || !model.listed
        ? null
        : h.ol
            .key("matches")
            .class("max-h-48 overflow-y-auto border-t py-1 text-xs desk:max-h-56")
            .attr("aria-label", "Matches")
            .children(
              found.matches.map((match, index) =>
                h.lazy(MatchRow, match, index, index === model.current),
              ),
            ),
    );
};

const PressedShare = Mount.makeStream("PressedShare", {}, (bar: HTMLElement) =>
  Stream.fromEventListener<PointerEvent>(bar, "pointerdown").pipe(
    Stream.map(({ clientX }) => {
      const { left, width } = bar.getBoundingClientRect();
      return LargeFileMessage.WentTo({ share: (clientX - left) / width });
    }),
  ),
);

const SHARE_STEPS: Readonly<Record<string, number>> = {
  PageUp: -0.1,
  PageDown: 0.1,
  ArrowLeft: -0.01,
  ArrowDown: -0.01,
  ArrowRight: 0.01,
  ArrowUp: 0.01,
};

const shareKeyed = (key: string, at: number) => {
  if (key === "Home") return LargeFileMessage.JumpedTo({ to: "start" });
  if (key === "End") return LargeFileMessage.JumpedTo({ to: "end" });
  const step = SHARE_STEPS[key];
  return step === undefined ? undefined : LargeFileMessage.WentTo({ share: at + step });
};

const PositionBar = (h: Html.H<LargeFileMessage>, place: WindowPlace | null, size: number) => {
  const { start, end, top, line } = place ?? { start: 0, end: 0, top: 0, line: null };
  const whole = place?.size ?? size;
  const share = (bytes: number) => (whole === 0 ? 0 : Math.min(100, (bytes / whole) * 100));
  return h.div
    .key("position")
    .class(
      "flex min-h-11 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t px-3 py-1.5 phone:pb-safe-2",
    )
    .children(
      h.div
        .class("group relative h-5 min-w-24 flex-1 basis-32 cursor-pointer rounded-sm focus-ring")
        .attrs({
          role: "slider",
          tabindex: "0",
          "aria-label": "Position in file",
          "aria-valuemin": "0",
          "aria-valuemax": "100",
          "aria-valuenow": `${Math.round(share(top))}`,
          "aria-valuetext": `${Bytes.format(top)} of ${Bytes.format(whole)}`,
        })
        .on("keydown", ({ key }) => shareKeyed(key, share(top) / 100), { preventDefault: true })
        .onMount(PressedShare())
        .children(
          h.div
            .class(
              "absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-muted group-hover:bg-muted-foreground/20",
            )
            .children(
              h.div
                .class("absolute inset-y-0 rounded-full bg-primary/30")
                .attr("data-testid", "loaded-range")
                .style({
                  left: `${share(start)}%`,
                  width: `${Math.max(0.5, share(end) - share(start))}%`,
                }),
            ),
          h.div
            .class(
              "absolute top-1/2 h-3.5 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary",
            )
            .attr("aria-hidden", "true")
            .style({ left: `${share(top)}%` }),
        ),
      h.span
        .class("flex gap-x-3 text-xs whitespace-nowrap text-muted-foreground tabular-nums")
        .children(
          h.span.children(
            describeSpan(start, end),
            h.span.class("@max-md:hidden").children(` of ${Bytes.format(whole)}`),
          ),
          line === null ? null : h.span.children(`Line ${line.toLocaleString("en")}`),
        ),
      Button(h, {
        size: "toolbar",
        className: "ml-auto @max-md:w-8 @max-md:px-0",
        onPress: LargeFileMessage.ClickedDownload(),
        children: [Icon(h, "download"), h.span.class("@max-md:sr-only").children("Download")],
      }),
    );
};

const ViewOnlyNotice = (h: Html.H<LargeFileMessage>, canWrite: boolean) => {
  const limit = Bytes.format(Bytes.WHOLE_FILE_MAX);
  return h.div
    .key("view-only")
    .class(
      "flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground",
    )
    .attr("role", "note")
    .children(
      Icon(h, "info", "size-3.5"),
      h.span
        .class("min-w-0 flex-1")
        .children(
          h.span
            .class("@max-md:hidden")
            .children(
              `Files over ${limit} are view-only in the browser. Download it to edit it locally, or replace it with an upload.`,
            ),
          h.span.class("@md:hidden").children(`View-only over ${limit}.`),
        ),
      h.span.class("flex gap-1 phone:hidden").children(
        Button(h, {
          variant: "ghost",
          size: "xs",
          onPress: LargeFileMessage.ClickedDownload(),
          children: ["Download"],
        }),
        canWrite
          ? Button(h, {
              variant: "ghost",
              size: "xs",
              onPress: LargeFileMessage.ClickedReplace(),
              children: ["Replace…"],
            })
          : null,
      ),
    );
};

const LargeFileEvents = UiSchema.TaggedEnum({ AskedReplace: {}, FoundBinary: {} });

export const LargeFileViewer = Html.component({
  name: "LargeFileViewer",
  props: Schema.Struct({
    unitId: Ids.UnitId,
    path: Schema.String,
    size: Schema.Finite,
    wrap: Schema.Boolean,
    canWrite: Schema.Boolean,
    /** Goes up each time the menu asks for the find bar. */
    finds: Schema.Finite,
  }),
  model: LargeFileModel,
  message: LargeFileMessage,
  events: LargeFileEvents,
  reads: { viewport: Viewport },
  queries: {
    search: {
      query: SearchFile,
      args: ({ props, model }) =>
        model.searched === null
          ? undefined
          : { unitId: props.unitId, path: props.path, ...model.searched },
      dropPrevious: true,
    },
  },
}).make({
  init: ({ props }) => ({
    place: null,
    binary: false,
    problem: null,
    query: "",
    caseSensitive: false,
    searched: null,
    current: null,
    listed: true,
    jump: { id: 0, to: openingOf(props.path), match: null },
    find: null,
    matches: null,
    step: null,
  }),
  onPropsChange: (props, previous) =>
    props.finds === previous.finds ? undefined : LargeFileMessage.RequestedFind({ search: "" }),
  update: {
    Moved: ($, { place }) => $.evolve({ place, problem: null }),
    FoundBinary: ($) => $.evolve({ binary: true }).emit(LargeFileEvents.FoundBinary()),
    Failed: ($, { problem }) => $.evolve({ problem }),
    UpdatedQuery: ($, { query }) => $.evolve({ query }),
    ToggledCase: ($) => $.evolve({ caseSensitive: (on) => !on }),
    SubmittedSearch: ($, { back }) => {
      const { query, caseSensitive, searched } = $.model;
      if (query === "") return $.evolve({ searched: null, current: null });
      return searched?.query === query && searched.caseSensitive === caseSensitive
        ? $.evolve(stepped($.model, $.queries.search, back ? -1 : 1))
        : $.evolve({ searched: { query, caseSensitive }, current: null, listed: true });
    },
    Stepped: ($, { by }) => $.evolve(stepped($.model, $.queries.search, by)),
    ClickedMatch: ($, { index }) =>
      $.evolve({
        ...shownMatch($.model, $.queries.search, index),
        // A phone does not have room for both the list and the line.
        ...($.reads.viewport.shell === "phone" ? { listed: false } : {}),
      }),
    ToggledList: ($) => $.evolve({ listed: (listed) => !listed }),
    JumpedTo: ($, { to }) =>
      $.evolve({ jump: ({ id }) => ({ id: id + 1, to, match: null }), problem: null }),
    WentTo: ($, { share }) => {
      const size = $.model.place?.size ?? $.props.size;
      const to = Math.round(Math.max(0, Math.min(1, share)) * size);
      return $.evolve({ jump: ({ id }) => ({ id: id + 1, to, match: null }), problem: null });
    },
    RequestedFind: ($, { search }) =>
      $.evolve({
        find: (find) => ({ ...(find ?? NO_FIND), ...(search === "" ? {} : { search }) }),
      }),
    ChangedFind: ($, { find }) =>
      $.evolve({ find, matches: find === null ? null : $.model.matches }),
    ChangedMatches: ($, { matches }) => $.evolve({ matches }),
    SteppedFind: ($, { action }) =>
      $.evolve({ step: (step) => ({ id: (step?.id ?? 0) + 1, action, text: "" }) }),
    ClickedReplace: ($) => $.emit(LargeFileEvents.AskedReplace()),
    ClickedDownload: ($) =>
      $.run(DownloadFiles.make({ unitId: $.props.unitId, paths: [$.props.path] })),
  },
  view: (h, model) => {
    const { path, unitId, size, wrap, canWrite } = h.props;
    if (model.binary)
      return DownloadInstead(h, {
        title: "Cannot show in browser",
        reason: "This file contains binary data.",
        onDownload: LargeFileMessage.ClickedDownload(),
      });
    return h.div.class("flex min-h-0 flex-1 flex-col").children(
      ViewOnlyNotice(h, canWrite),
      SearchBar(h, model, h.queries.search),
      model.problem === null
        ? null
        : h.div
            .key("problem")
            .class("m-2")
            .children(
              ProblemBanner(h, {
                error: model.problem,
                retry: {
                  onPress: LargeFileMessage.JumpedTo({ to: model.place?.top ?? model.jump.to }),
                  pending: false,
                  untracked: true,
                },
              }),
            ),
      h.div
        .key("text")
        .class("flex min-h-0 flex-1 flex-col")
        .children(
          model.find === null
            ? null
            : EditorFindBar(h, {
                find: model.find,
                matches: model.matches,
                readOnly: true,
                onFind: (find) => LargeFileMessage.ChangedFind({ find }),
                onStep: (action) => LargeFileMessage.SteppedFind({ action }),
                onClose: LargeFileMessage.ChangedFind({ find: null }),
              }),
          h.div
            .key("window")
            .class("file-text file-text-read min-h-0 flex-1 overflow-hidden font-mono")
            .attr("data-slot", "code-editor")
            .onMount(
              LargeFileWindow({
                unitId,
                path,
                size,
                wrap,
                jump: model.jump,
                find: model.find,
                step: model.step,
              }).pipe(Mount.map(messageOf)),
            ),
        ),
      PositionBar(h, model.place, size),
    );
  },
});
