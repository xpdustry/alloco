import { Catalog, type Console, Ids, type Runtime } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Component, type Query, Subscription, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import {
  type Closed,
  type ConsoleBuffer,
  EMPTY,
  type Hole,
  holesOf,
  type Older,
} from "../api/consoleBuffer.ts";
import { ConsoleFeed } from "../api/ConsoleFeed.ts";
import { AskConsole } from "../api/ConsoleRequests.ts";
import { ListRecipes } from "../api/queries.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { ServerClient } from "../api/ServerApi.ts";
import { SendConsoleCommand } from "../api/serverCommands.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { ListUnitRuns, ReadRunLogs } from "../api/unitRuns.ts";
import { followChoice, KeepChoice } from "../browser/localChoices.ts";
import { ReplaceView } from "../navigation/Navigation.ts";
import { paths } from "../navigation/routes.ts";
import { consoleOf } from "../server/consoleLink.ts";
import { describeRun, linkedRunOf } from "../server/runs.ts";
import { onUnit, type Right, rightsOf } from "../server/settings/serverRights.ts";
import { isActive } from "../server/unitView.ts";
import { Badge } from "../ui/Badge.ts";
import { Button, buttonLook } from "../ui/Button.ts";
import { Pane, PaneBar } from "../ui/Card.ts";
import { formatDuration, ticks } from "../ui/clock.ts";
import { copiedNotice, CopyText } from "../ui/CopyValue.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { Menu, type MenuEntry } from "../ui/Menu.ts";
import { undoNotice } from "../ui/notices.ts";
import { formatDayHeading, RelativeTime } from "../ui/RelativeTime.ts";
import { ToolbarToggle } from "../ui/ToolbarToggle.ts";
import { Viewport } from "../ui/Viewport.ts";
import { stripAnsi } from "./ansi.ts";
import { CommandBar } from "./CommandBar.ts";
import { chipsForRecipe } from "./composer.ts";
import { LogBar } from "./LogBar.ts";
import { keyOf, LogLines, type LogRow, PlainLine } from "./LogLines.ts";
import { logsText } from "./logSearch.ts";
import {
  applyLog,
  followLogLook,
  initialLog,
  isTailing,
  keepLogLook,
  LogAction,
  LogState,
  searchOf,
} from "./logState.ts";
import { rowsOf, withRunMarks } from "./runMarks.ts";
import { SavedLogs } from "./SavedLogs.ts";

const PAST_RUNS = 10;
const REPLY_WINDOW_MS = 5000;
const REPLY_LINES = 10;

interface PastRun {
  readonly run: Runtime.UnitRun;
  readonly view: ReturnType<typeof describeRun>;
}

const describedOf = (runs: ReadonlyArray<Runtime.UnitRun>): ReadonlyArray<PastRun> =>
  runs.map((run, index) => ({ run, view: describeRun(run, index > 0) }));

const pastOf = (runs: ReadonlyArray<Runtime.UnitRun>): ReadonlyArray<PastRun> =>
  describedOf(runs)
    .filter(({ run }) => run.exitedAt !== null)
    .slice(0, PAST_RUNS);

const clock = (at: DateTime.Utc) =>
  DateTime.formatLocal(at, { locale: "en-GB", timeStyle: "medium" });

const pastRunEntries = (
  runs: ReadonlyArray<PastRun>,
  opened: Ids.RunId | null,
  now: DateTime.Utc | null,
): ReadonlyArray<MenuEntry> =>
  runs.map(({ run, view }) => ({
    value: run.id,
    label: view.label,
    mark: { dot: view.tone === "destructive" ? "danger" : "idle" },
    note: [
      now === null ? null : formatDayHeading(run.startedAt, now),
      clock(run.startedAt),
      run.hasLogs ? null : "No saved logs",
    ]
      .filter((part) => part !== null)
      .join(" "),
    current: run.id === opened,
    disabled: !run.hasLogs,
  }));

/** The output answering the first command echoed after `after`: the lines up to the next command, within a few seconds of the echo on the node's clock. */
const repliesTo = (lines: ReadonlyArray<Console.ConsoleLine>, after: number | null) => {
  if (after === null) return [];
  const echo = lines.findIndex((line) => line.seq > after && line.stream === "stdin");
  const asked = lines[echo];
  if (asked === undefined) return [];
  const until = DateTime.toEpochMillis(asked.at) + REPLY_WINDOW_MS;
  const rest = lines.slice(echo + 1);
  const end = rest.findIndex(
    (line) => line.stream === "stdin" || DateTime.toEpochMillis(line.at) > until,
  );
  return (end === -1 ? rest : rest.slice(0, end))
    .slice(0, REPLY_LINES)
    .map((line) => ({ seq: line.seq, text: stripAnsi(line.text) }));
};

type Line = Console.ConsoleLine;
type FeedRead = Query.Result<typeof ConsoleFeed>;

const RIGHTS = ["console.write", "power.read"] as const;

const PREVIEW_LINES = 100;
const PHONE_LINES = 6;
const NO_RUNS: ReadonlyArray<Runtime.UnitRun> = [];
/** How many pages of runs to read for the crash a link names. */
const MAX_CRASH_PAGES = 5;

export const pinKey = (unitId: Ids.UnitId) => `alloco_console_overview_${unitId}`;

export const isPinned = (kept: string | null, unit: Catalog.Unit) =>
  kept === null ? consoleOf(unit).canType : kept === "on";

const refusalOf = (read: Query.Result<typeof CheckAccess>, { allowed, missing }: Right) =>
  missing ?? (!allowed && AsyncResult.isFailure(read) ? "Could not verify permissions." : null);

const outputOf = (read: FeedRead) => (AsyncResult.isSuccess(read) ? read.value : EMPTY);

const CLOSED: Readonly<Record<Closed, string>> = {
  expired: "Session expired. Sign in again.",
  forbidden: "You no longer have access to this console.",
};

const isConnected = ({ ready, attempt, closed }: ConsoleBuffer) =>
  ready && attempt === 0 && closed === null;

const Cleared = Schema.Struct({ stream: Schema.Finite, seq: Schema.Finite });

/** Line numbers from before the console started over say nothing about its new lines. */
const clearedIn = ({ stream }: ConsoleBuffer, cleared: typeof Cleared.Type | null) =>
  cleared?.stream === stream ? cleared.seq : null;

const linesAfter = (lines: ReadonlyArray<Line>, cleared: number | null) =>
  cleared === null ? lines : lines.filter(({ seq }) => seq > cleared);

const holesAfter = (holes: ReadonlyArray<Hole>, cleared: number | null) =>
  cleared === null ? holes : holes.filter(({ to }) => to > cleared);

/** The list reports a passing position while it holds the view in place around new rows. */
const SETTLE = Duration.millis(50);

/** Loads older lines near the oldest one, and lets go of them back on the newest one. */
const wantedOf = (
  output: ConsoleBuffer,
  { log, cleared }: { readonly log: LogState; readonly cleared: typeof Cleared.Type | null },
) => {
  if (isTailing(log)) return output.readsBack && log.atEnd ? "tail" : null;
  const loads = output.older === "more" && clearedIn(output, cleared) === null;
  return loads && log.nearStart && !log.atEnd ? "older" : null;
};

const Connection = <M>(
  h: Html.H<M>,
  { attempt, closed }: ConsoleBuffer,
  notice: string | null = null,
) => {
  const message =
    closed !== null
      ? CLOSED[closed]
      : attempt > 0
        ? `Reconnecting to the console (attempt ${attempt})`
        : notice;
  return h.p
    .key("connection")
    .class(message === null ? "sr-only" : "px-3 py-1 text-xs wrap-anywhere text-warning-foreground")
    .attr("role", "status")
    .children(message);
};

const Replies = <M>(h: Html.H<M>, lines: ReadonlyArray<Line>, asked: number | null) =>
  h.div
    .key("replies")
    .class("sr-only")
    .attr("aria-live", "polite")
    .children(repliesTo(lines, asked).map(({ seq, text }) => h.p.key(`${seq}`).children(text)));

const Connecting = <M>(h: Html.H<M>) =>
  h.p
    .class("animate-grace-in font-sans text-muted-foreground opacity-0 motion-reduce:opacity-100")
    .attr("role", "status")
    .children("Connecting…");

/** Shared live-log body (`Connection`, `LogLines`, and screen-reader `Replies`) for both the full console and overview preview. */
const LiveLogBody = <M, const E extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly output: ConsoleBuffer;
    readonly rows: ReadonlyArray<LogRow>;
    readonly state: LogState;
    readonly asked: number | null;
    readonly on: (action: LogAction) => M;
    readonly notice?: string | null;
    readonly search?: ReturnType<typeof searchOf>;
    readonly older?: { readonly state: Older; readonly onLoad: M };
    readonly settles?: "start" | "end";
    readonly compact?: boolean;
    readonly className?: string;
    readonly inset?: string;
    readonly empty: E;
  },
) => [
  Connection(h, options.output, options.notice ?? null),
  LogLines(h, {
    label: "Console output",
    rows: options.rows,
    keys: options.rows.map(keyOf),
    state: options.state,
    dataset: `${options.output.stream}`,
    on: options.on,
    ...(options.search === undefined ? {} : { search: options.search }),
    ...(options.older === undefined ? {} : { older: options.older }),
    ...(options.settles === undefined ? {} : { settles: options.settles }),
    ...(options.compact === undefined ? {} : { compact: options.compact }),
    ...(options.className === undefined ? {} : { className: options.className }),
    ...(options.inset === undefined ? {} : { inset: options.inset }),
    empty:
      options.output.closed !== null ? [] : options.output.ready ? options.empty : [Connecting(h)],
  }),
  Replies(h, options.output.lines, options.asked),
];

const linkOf = (search: string) => {
  const query = new URLSearchParams(search);
  return { run: query.get("run"), crashed: query.get("crashed") };
};

interface Opened {
  readonly runId: Ids.RunId;
  readonly past: PastRun | null;
}

const decodeRunId = Schema.decodeUnknownOption(Ids.RunId);

const openedOf = (runs: ReadonlyArray<Runtime.UnitRun>, search: string): Opened | null => {
  const link = linkOf(search);
  const linked = linkedRunOf(runs, link);
  const past = describedOf(runs).find(({ run }) => run.id === linked?.id) ?? null;
  if (past !== null) return { runId: past.run.id, past };
  // A run outside the pages read so far still has its logs.
  return Option.match(decodeRunId(link.run), {
    onNone: () => null,
    onSome: (runId) => ({ runId, past: null }),
  });
};

const RunDetail = <M>(h: Html.H<M>, past: PastRun | null) =>
  h.div
    .class(
      "flex flex-wrap items-center gap-x-2 gap-y-1 border-b px-3 py-2 text-xs text-muted-foreground",
    )
    .attr("data-one-line", "")
    .children(
      Badge(h, { variant: past?.view.tone ?? "secondary" }).children(
        past?.view.label ?? "Past run",
      ),
      past?.view.detail,
      // One piece, so that a narrow line breaks before it and never in it.
      past === null
        ? null
        : h.span
            .key("when")
            .class("whitespace-nowrap")
            .children(
              "Started ",
              RelativeTime(h, { key: "started", props: { at: past.run.startedAt } }),
              past.run.exitedAt === null
                ? null
                : `, ran ${formatDuration(past.run.startedAt, past.run.exitedAt)}`,
            ),
    );

const ConsoleMessage = UiSchema.TaggedEnum({
  Acted: { action: LogAction },
  ClickedCopy: {},
  SettledCopy: { copied: Schema.Boolean },
  ClickedClear: {},
  ReadPin: { value: Schema.NullOr(Schema.String) },
  ClickedPin: {},
  SentCommand: {},
  OpenedRun: { runId: Ids.RunId },
  ClosedRun: {},
  NeededOlderRuns: {},
  ClickedOlder: {},
  Settled: { ask: Schema.Literals(["older", "tail"]) },
  Ticked: { now: Schema.DateTimeUtc },
});

const TASKS = {
  copy: ConsoleMessage.ClickedCopy(),
  clear: ConsoleMessage.ClickedClear(),
  pin: ConsoleMessage.ClickedPin(),
};

type H = Html.H<typeof ConsoleMessage.Type>;
type PastRuns = ReturnType<typeof pastOf>;

const PastRuns = (h: H, past: PastRuns, opened: Ids.RunId | null, now: DateTime.Utc | null) =>
  Menu(h, {
    key: "past",
    props: {
      label: "Past runs",
      entries: pastRunEntries(past, opened, now),
      align: "start",
      popup: "max-w-72 min-w-56",
      look: buttonLook({
        variant: "ghost",
        size: "toolbar",
        className: "gap-1 px-1.5 @xs/log:gap-2 @xs/log:px-2",
      }),
      attrs: { "data-compact-control": "toolbar" },
    },
    onEmit: {
      Picked: ({ value }) => ConsoleMessage.OpenedRun({ runId: Ids.RunId.make(value) }),
    },
    slots: {
      trigger: [
        Icon(h, "history", "hidden @xs/log:block"),
        "Past runs",
        Icon(h, "chevronDown", "opacity-60"),
      ],
      footer: null,
    },
  });

const NoOutput = (h: H, offered: PastRuns[number] | undefined, isLast: boolean) =>
  h.div.class("flex flex-col items-start gap-2").children(
    h.p.class("text-muted-foreground").children("No output yet"),
    offered === undefined
      ? null
      : Button(h, {
          size: "sm",
          className: "font-sans",
          onPress: ConsoleMessage.OpenedRun({ runId: offered.run.id }),
          children: [Icon(h, "history"), isLast ? "View last run logs" : "View latest saved logs"],
        }),
  );

const Composer = (h: H, hidden: boolean, props: Parameters<typeof CommandBar>[1]["props"]) =>
  h.div
    .key("composer")
    .class("shrink-0 tight:not-focus-within:hidden")
    .attr("hidden", hidden ? "" : undefined)
    .children(
      CommandBar(h, {
        key: "command",
        props,
        onEmit: { Sent: () => ConsoleMessage.SentCommand() },
      }),
    );

const PastRun = (
  h: H,
  unitId: Ids.UnitId,
  opened: NonNullable<ReturnType<typeof openedOf>>,
  running: boolean,
  picker: ReturnType<typeof PastRuns> | null,
) =>
  SavedLogs(h, {
    key: `run:${opened.runId}`,
    props: { unitId, runId: opened.runId },
    slots: {
      start: [
        Button(h, {
          size: "toolbar",
          onPress: ConsoleMessage.ClosedRun(),
          children: [Icon(h, "chevronLeft"), running ? "Live" : "Latest"],
        }),
        picker,
      ],
      detail: [RunDetail(h, opened.past)],
    },
  });

const Frame = (
  h: H,
  {
    phone,
    canType,
    saved,
  }: {
    readonly phone: boolean;
    readonly canType: boolean;
    readonly saved: boolean;
  },
) =>
  phone
    ? h.div
        .class(
          "flex h-0 min-h-0 grow flex-col overflow-hidden bg-background console-frame",
          canType && saved && "phone-sheet-bottom",
        )
        .attrs({ "data-slot": "console-mobile", "data-dockless": canType ? "" : undefined })
    : Pane(h, "-mb-7 h-0 min-h-72 grow overflow-hidden").attr("data-slot", "console");

const ConsolePanelNoDeps = Html.component({
  name: "ConsolePanel",
  props: Schema.Struct({ unit: Catalog.Unit, search: Schema.String }),
  model: Schema.Struct({
    log: LogState,
    /** The last line there was when the view was cleared. */
    cleared: Schema.NullOr(Cleared),
    /** The last line there was when a command was sent. */
    asked: Schema.NullOr(Schema.Finite),
    pin: Schema.NullOr(Schema.String),
    now: Schema.NullOr(Schema.DateTimeUtc),
  }),
  message: ConsoleMessage,
  reads: { viewport: Viewport },
  queries: {
    feed: { query: ConsoleFeed, args: ({ props }) => ({ unitId: props.unit.id }) },
    access: {
      query: CheckAccess,
      args: ({ props }) => ({ checks: onUnit(props.unit.id, RIGHTS) }),
    },
    runs: {
      query: ListUnitRuns,
      args: ({ props, queries }) =>
        rightsOf(queries.access, RIGHTS)("power.read").allowed
          ? { unitId: props.unit.id }
          : undefined,
    },
    recipes: {
      query: ListRecipes,
      args: ({ props }) => (props.unit.recipeId === null ? undefined : { query: {} }),
    },
  },
}).make({
  init: () => ({ log: initialLog, cleared: null, asked: null, pin: null, now: null }),
  update: ($, message) => {
    const { unit } = $.props;
    const output = outputOf($.queries.feed);
    const { lines, stream } = output;
    const cleared = clearedIn(output, $.model.cleared);
    const shown = linesAfter(lines, cleared);
    const last = lines.at(-1)?.seq ?? null;
    return ConsoleMessage.match(message, {
      Acted: ({ action }) => {
        const log = applyLog($.model.log, action, shown);
        const keep = keepLogLook(log, action);
        const next = $.evolve({ log });
        return keep === null ? next : next.run(keep.pipe(Command.asNoop));
      },
      ClickedOlder: () =>
        $.evolve({ log: (log) => ({ ...log, follow: false }) }).run(
          AskConsole.make({ unitId: unit.id, ask: "older" }).pipe(Command.asNoop),
        ),
      Settled: ({ ask }) => $.run(AskConsole.make({ unitId: unit.id, ask }).pipe(Command.asNoop)),
      ClickedCopy: () =>
        $.run(
          CopyText.make({ text: Redacted.make(logsText(shown)) }).pipe(
            Command.map((copied) => ConsoleMessage.SettledCopy({ copied })),
          ),
        ),
      SettledCopy: ({ copied }) => $.send(ToastProvider, copiedNotice("Logs", copied)),
      ClickedClear: () =>
        $.evolve({
          cleared: last === null ? null : { stream, seq: last },
          log: applyLog({ ...$.model.log, follow: true }, LogAction.ClosedFind(), []),
        }),
      ReadPin: ({ value }) => $.evolve({ pin: value }),
      ClickedPin: () =>
        $.run(
          KeepChoice.make({
            key: pinKey(unit.id),
            value: isPinned($.model.pin, unit) ? "off" : "on",
          }).pipe(Command.asNoop),
        ),
      SentCommand: () =>
        $.evolve({
          asked: last ?? -1,
          log: applyLog($.model.log, LogAction.AskedLatest(), shown),
        }),
      OpenedRun: ({ runId }) =>
        $.run(ReplaceView.make({ name: "run", value: runId }).pipe(Command.asNoop)),
      ClosedRun: () =>
        $.evolve({ log: applyLog($.model.log, LogAction.AskedLatest(), shown) })

          .run(ReplaceView.make({ name: "run", value: null }).pipe(Command.asNoop))
          .run(ReplaceView.make({ name: "crashed", value: null }).pipe(Command.asNoop)),
      NeededOlderRuns: () => $.loadMore("runs"),
      Ticked: ({ now }) => $.evolve({ now }),
    });
  },
  subscriptions: ({ props, model, queries }) => {
    const ask = wantedOf(outputOf(queries.feed), model);
    const runs = retainedQueryValue(queries.runs);
    const link = linkOf(props.search);
    const searching =
      link.run === null &&
      link.crashed !== null &&
      runs !== null &&
      runs.more._tag === "Available" &&
      runs.pages.length < MAX_CRASH_PAGES &&
      linkedRunOf(runs.items, link) === undefined;
    return [
      ...followLogLook((action) => ConsoleMessage.Acted({ action })),
      followChoice(pinKey(props.unit.id), (value) => ConsoleMessage.ReadPin({ value })),
      Subscription.make(
        "ticks",
        Stream.map(ticks, (now) => ConsoleMessage.Ticked({ now })),
      ),
      ...(ask === null
        ? []
        : [
            Subscription.make(
              `settled:${ask}`,
              Stream.fromEffect(Effect.as(Effect.sleep(SETTLE), ConsoleMessage.Settled({ ask }))),
            ),
          ]),
      ...(searching
        ? [
            Subscription.make(
              `older:${runs.pages.length}`,
              Stream.succeed(ConsoleMessage.NeededOlderRuns()),
            ),
          ]
        : []),
    ];
  },
  view: (h, { log, cleared: clear, asked, pin, now }) => {
    const { unit, search: address } = h.props;
    const { feed, access, recipes } = h.queries;
    const phone = h.reads.viewport.shell === "phone";
    const { canType } = consoleOf(unit);
    const running = isActive(unit);
    const write = rightsOf(access, RIGHTS)("console.write");
    const refusal = refusalOf(access, write);
    const history = retainedQueryValue(h.queries.runs);
    const runs = history?.items ?? NO_RUNS;
    const past = pastOf(runs);
    const opened = openedOf(runs, address);
    const offered = running ? undefined : past.find(({ run }) => run.hasLogs);
    const output = outputOf(feed);
    const { lines, older } = output;
    const cleared = clearedIn(output, clear);
    const shown = linesAfter(lines, cleared);
    const search = searchOf(shown, log);
    const rows = withRunMarks(rowsOf(shown, holesAfter(holesOf(output), cleared)), runs);
    const missing =
      linkOf(address).crashed !== null &&
      opened === null &&
      history !== null &&
      history.more._tag === "End";
    const picker = past.length === 0 ? null : PastRuns(h, past, opened?.runId ?? null, now);
    const live = () => [
      LogBar(h, {
        key: "bar",
        props: {
          look: { wrap: log.wrap, stamps: log.stamps },
          timed: true,
          query: log.query,
          caption: search.caption,
          canStep: search.current !== undefined,
          empty: shown.length === 0,
          follow: log.follow,
          pinned: isPinned(pin, unit),
        },
        onEmit: {
          Acted: ({ action }) => ConsoleMessage.Acted({ action }),
          Asked: ({ task }) => TASKS[task],
        },
        slots: { start: [picker] },
      }),
      ...LiveLogBody(h, {
        output,
        rows,
        state: log,
        asked,
        notice: missing ? "No saved logs found for that crash." : null,
        search,
        ...(cleared === null && shown.length > 0
          ? { older: { state: older, onLoad: ConsoleMessage.ClickedOlder() } }
          : {}),
        settles: phone ? "end" : "start",
        on: (action) => ConsoleMessage.Acted({ action }),
        className: "flex-1 bg-background",
        ...(phone && !canType ? { inset: "phone:pb-(--foot,0px)" } : {}),
        empty: [NoOutput(h, offered, offered === past[0])],
      }),
    ];
    const content = [
      ...(opened === null ? live() : [PastRun(h, unit.id, opened, running, picker)]),
      canType
        ? Composer(h, opened !== null, {
            unitId: unit.id,
            running,
            connected: isConnected(output),
            checking: !write.allowed && refusal === null,
            refusal,
            phone,
            chips: phone ? chipsForRecipe(unit, retainedQueryValue(recipes)?.recipes) : [],
          })
        : null,
    ];
    return Frame(h, { phone, canType, saved: opened !== null }).children(content);
  },
});

const sendingLayer = SendConsoleCommand.layerLasting.pipe(Layer.provide(ServerClient.layer));

export const ConsolePanel = ConsolePanelNoDeps.pipe(
  Component.provide([
    ConsoleFeed.layer,
    ListUnitRuns.layerLive,
    ReadRunLogs.layerLive,
    ReplaceView.layer,
    sendingLayer,
  ]),
);

const PreviewMessage = UiSchema.TaggedEnum({
  Acted: { action: LogAction },
  ClickedUnpin: {},
  SentCommand: {},
});

/** The preview goes away with its button, so the focus moves to where the console still is. */
const FocusConsoleTab = Command.make("FocusConsoleTab", {}, () =>
  Effect.sync(() =>
    document
      .querySelector<HTMLElement>('[data-section-nav] [data-section="console"]')
      ?.focus({ preventScroll: true }),
  ),
);

/** The end of the console, kept on the overview until someone unpins it. */
export const ConsolePreview = Html.component({
  name: "ConsolePreview",
  props: Schema.Struct({ unit: Catalog.Unit, orgId: Schema.NullOr(Ids.OrgId) }),
  model: Schema.Struct({ log: LogState, asked: Schema.NullOr(Schema.Finite) }),
  message: PreviewMessage,
  queries: {
    feed: { query: ConsoleFeed, args: ({ props }) => ({ unitId: props.unit.id }) },
    access: {
      query: CheckAccess,
      args: ({ props }) => ({ checks: onUnit(props.unit.id, RIGHTS) }),
    },
  },
})
  .make({
    init: () => ({ log: initialLog, asked: null }),
    update: ($, message) => {
      const { unit } = $.props;
      const { lines } = outputOf($.queries.feed);
      return PreviewMessage.match(message, {
        Acted: ({ action }) => {
          const log = applyLog($.model.log, action, lines);
          const keep = keepLogLook(log, action);
          const next = $.evolve({ log });
          return keep === null ? next : next.run(keep.pipe(Command.asNoop));
        },
        ClickedUnpin: () => {
          const { label } = consoleOf(unit);
          const key = pinKey(unit.id);
          return $.run(FocusConsoleTab.make().pipe(Command.asNoop))
            .run(KeepChoice.make({ key, value: "off" }).pipe(Command.asNoop))
            .send(
              ToastProvider,
              undoNotice(`${label} unpinned`, `It's still in the ${label} tab.`, key, "on"),
            );
        },
        SentCommand: () =>
          $.evolve({
            asked: lines.at(-1)?.seq ?? -1,
            log: applyLog($.model.log, LogAction.AskedLatest(), lines),
          }),
      });
    },
    subscriptions: () => followLogLook((action) => PreviewMessage.Acted({ action })),
    view: (h, { log, asked }) => {
      const { unit, orgId } = h.props;
      const { feed, access } = h.queries;
      const { label, canType, expand } = consoleOf(unit);
      const output = outputOf(feed);
      const { lines } = output;
      const write = rightsOf(access, RIGHTS)("console.write");
      const refusal = refusalOf(access, write);
      const recent = lines.slice(-PREVIEW_LINES);
      const holes = holesOf(output);
      const from = recent.length < lines.length ? recent[0]?.seq : undefined;
      const rows = rowsOf(
        recent,
        from === undefined ? holes : holes.filter((hole) => hole.to >= from),
      );
      const toggle = (options: {
        readonly label: string;
        readonly icon: "wrap" | "clock" | "pin";
        readonly pressed: boolean;
        readonly iconClass?: string;
        readonly onPress: typeof PreviewMessage.Type;
      }) =>
        ToolbarToggle(h, {
          key: options.icon,
          props: {
            label: options.label,
            icon: options.icon,
            pressed: options.pressed,
            className: options.pressed ? "bg-secondary text-secondary-foreground" : "",
            ...(options.iconClass === undefined ? {} : { iconClass: options.iconClass }),
          },
          onEmit: { Pressed: () => options.onPress },
        });
      return Pane(h, "min-w-0 overflow-hidden").children(
        PaneBar(h, "justify-between gap-1").children(
          h.h2
            .class("min-w-0 flex-1 text-sm font-medium")
            .attr("aria-label", label)
            .children(
              Link(h, paths.server(unit.id, "console", orgId))
                .class(
                  "group flex h-8 items-center gap-2 rounded-md focus-ring-inset hover:text-brand",
                )
                .attrs({ "aria-label": expand, "data-compact-control": "toolbar" })
                .children(
                  Icon(h, "console", "text-muted-foreground"),
                  label,
                  Icon(h, "maximize", "size-3.5 text-muted-foreground group-hover:text-current"),
                ),
            ),
          h.div.class("flex toolbar-icons").children(
            toggle({
              label: "Wrap long lines",
              icon: "wrap",
              pressed: log.wrap,
              onPress: PreviewMessage.Acted({ action: LogAction.ToggledWrap() }),
            }),
            toggle({
              label: "Show timestamps",
              icon: "clock",
              pressed: log.stamps,
              onPress: PreviewMessage.Acted({ action: LogAction.ToggledStamps() }),
            }),
            toggle({
              label: "Unpin from overview",
              icon: "pin",
              pressed: true,
              iconClass: "text-warning-foreground",
              onPress: PreviewMessage.ClickedUnpin(),
            }),
          ),
        ),
        ...LiveLogBody(h, {
          output,
          rows,
          state: log,
          asked,
          on: (action) => PreviewMessage.Acted({ action }),
          compact: true,
          className: "h-44 bg-background/50 sm:h-96",
          empty: [h.p.class("text-muted-foreground").children("No output yet")],
        }),
        canType
          ? CommandBar(h, {
              key: "command",
              props: {
                unitId: unit.id,
                running: isActive(unit),
                connected: isConnected(output),
                checking: !write.allowed && refusal === null,
                refusal,
                phone: false,
                chips: [],
              },
              onEmit: { Sent: () => PreviewMessage.SentCommand() },
            })
          : null,
      );
    },
  })
  .pipe(Component.provide([ConsoleFeed.layer, sendingLayer]));

/** Keeps the preview's room while the person's access to it is checked. */
export const PreviewPlaceholder = <M>(h: Html.H<M>, unit: Catalog.Unit) =>
  Pane(h, "min-w-0 overflow-hidden")
    .key("console-room")
    .attr("aria-hidden", "true")
    .children(
      PaneBar(h, "gap-2 text-sm font-medium").children(
        h.div
          .class("flex h-8 items-center gap-2")
          .children(Icon(h, "console", "text-muted-foreground"), consoleOf(unit).label),
      ),
      h.div.class("h-44 bg-background/50 sm:h-96").attr("data-slot", "skeleton"),
      consoleOf(unit).canType ? h.div.class("h-13.25 border-t pointer-coarse:h-16.25") : null,
    );

const PhonePreviewMessage = UiSchema.TaggedEnum({ Acted: { action: LogAction } });

/** As tall empty as full, so what follows stays in place while lines arrive. */
export const PHONE_PREVIEW = "h-36 px-4 py-3 text-xs";

export const PhoneConsolePreview = Html.component({
  name: "PhoneConsolePreview",
  props: Schema.Struct({ unitId: Ids.UnitId }),
  model: Schema.Struct({ log: LogState }),
  message: PhonePreviewMessage,
  queries: {
    feed: { query: ConsoleFeed, args: ({ props }) => ({ unitId: props.unitId }) },
  },
})
  .make({
    init: () => ({ log: initialLog }),
    update: { Acted: ($, { action }) => $.set({ log: applyLog($.model.log, action, []) }) },
    subscriptions: () => followLogLook((action) => PhonePreviewMessage.Acted({ action })),
    view: (h, { log }) => {
      const output = outputOf(h.queries.feed);
      const { lines, ready, attempt, closed } = output;
      const recent = lines.slice(-PHONE_LINES);
      return h.div.class(PHONE_PREVIEW, "flex flex-col gap-1 font-mono leading-relaxed").children(
        closed !== null
          ? Connection(h, output)
          : recent.length === 0
            ? h.p
                .key("empty")
                .class("font-sans text-muted-foreground")
                .children(ready ? "No output yet" : "Connecting…")
            : h.div
                .key("lines")
                .class(
                  "flex min-h-0 flex-1 animate-in flex-col justify-end overflow-x-auto overflow-y-hidden duration-200 fade-in motion-reduce:animate-none [&>*]:shrink-0",
                )
                .children(recent.map((line) => PlainLine(h, line, log).key(`${line.seq}`))),
        closed === null && attempt > 0 ? Connection(h, output) : null,
      );
    },
  })
  .pipe(Component.provide(ConsoleFeed.layer));
