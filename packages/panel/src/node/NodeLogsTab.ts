import type { System } from "@alloco/contract";
import { System as Systems } from "@alloco/contract";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import { Command, Mount, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlMount } from "effect/ui/html";

import { ReadSystemLogs } from "../account/shared/accountOrgNodeApi.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { Button } from "../ui/Button.ts";
import { Pane, PaneBar } from "../ui/Card.ts";
import { ticks } from "../ui/clock.ts";
import { cn } from "../ui/cn.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { FilterField } from "../ui/FilterField.ts";
import { Icon, type IconName, Spinner } from "../ui/Icons.ts";
import { ToolbarToggle } from "../ui/ToolbarToggle.ts";
import { LogWrapping, SaveLogWrapping } from "./logWrapping.ts";
import { NodeLogLine } from "./NodeLogLine.ts";
import {
  isFilteredLog,
  levelsAfterClick,
  LOG_LEVELS,
  logDaysOf,
  type LogLevel,
} from "./nodeLogLines.ts";

const Levels = Schema.NonEmptyArray(Systems.SystemLogLevel);

const NodeLogsMessage = UiSchema.TaggedEnum({
  TypedSearch: { text: Schema.String },
  PausedTyping: { text: Schema.String },
  SubmittedSearch: {},
  ClickedLevel: { level: Systems.SystemLogLevel, clickCount: Schema.Finite },
  ClickedWrap: {},
  LearnedWrap: { wrap: Schema.Boolean },
  Ticked: { now: Schema.DateTimeUtc },
  ClickedRefresh: {},
  ClickedEverything: {},
  ReachedEnd: { visible: Schema.Boolean },
  ClickedOlder: {},
});
const Message = NodeLogsMessage;
type Message = typeof Message.Type;

const SEARCH_PAUSE = Duration.millis(250);

const WaitForTyping = Command.make("WaitForTyping", { args: { text: Schema.String } }, ({ text }) =>
  Effect.as(Effect.sleep(SEARCH_PAUSE), Message.PausedTyping({ text })),
);

const LOOKS: Readonly<
  Record<
    LogLevel,
    {
      readonly name: string;
      readonly icon: IconName;
      readonly count: keyof System.SystemLogCounts;
      readonly on: string;
    }
  >
> = {
  DEBUG: {
    name: "Debug",
    icon: "bug",
    count: "debug",
    on: "border-border bg-muted text-foreground",
  },
  INFO: {
    name: "Info",
    icon: "info",
    count: "info",
    on: "border-info-border bg-info-surface text-info-foreground",
  },
  WARN: {
    name: "Warnings",
    icon: "alert",
    count: "warn",
    on: "border-warning-border bg-warning-surface text-warning-foreground",
  },
  ERROR: {
    name: "Errors",
    icon: "error",
    count: "error",
    on: "border-destructive-border bg-destructive-surface text-destructive-foreground",
  },
};

const isAvailable = (
  level: LogLevel,
  levels: ReadonlyArray<LogLevel>,
  counts: System.SystemLogCounts | null,
) =>
  (counts !== null && counts[LOOKS[level].count] > 0) ||
  (levels.length === 1 && levels[0] === level);

const tipOf = (name: string, count: number | null, available: boolean) => {
  if (!available) return `${name} (none)`;
  return `${name}${count === null ? "" : ` (${count.toLocaleString("en")})`}. Double-click to solo.`;
};

const LevelToggles = (
  h: Html.H<Message>,
  levels: ReadonlyArray<LogLevel>,
  counts: System.SystemLogCounts | null,
) =>
  h.div
    .class("flex shrink-0 toolbar-icons phone:mr-auto")
    .attrs({ role: "group", "aria-label": "Levels" })
    .children(
      LOG_LEVELS.map((level) => {
        const { name, icon, on, count } = LOOKS[level];
        const available = isAvailable(level, levels, counts);
        const lines = counts?.[count] ?? null;
        const pressed = available && levels.includes(level);
        return ToolbarToggle(h, {
          key: level,
          props: {
            label: lines === null ? name : `${name}: ${lines}`,
            tip: tipOf(name, lines, available),
            icon,
            iconClass: "size-3.5",
            pressed,
            disabled: !available,
            className: pressed
              ? on
              : available
                ? "border-input text-muted-foreground hover:text-foreground"
                : "border-border/50 text-muted-foreground/30",
          },
          onEmit: { Pressed: ({ clickCount }) => Message.ClickedLevel({ level, clickCount }) },
        });
      }),
    );

export const NodeLogsTab = Html.component({
  name: "NodeLogsTab",
  model: Schema.Struct({
    draft: Schema.String,
    search: Schema.String,
    levels: Levels,
    before: Levels,
    wrap: Schema.Boolean,
    now: Schema.NullOr(Schema.DateTimeUtc),
  }),
  message: Message,
  queries: {
    logs: {
      query: ReadSystemLogs,
      args: ({ model }) => ({ levels: model.levels, search: model.search }),
    },
  },
}).make({
  init: () => ({
    draft: "",
    search: "",
    levels: LOG_LEVELS,
    before: LOG_LEVELS,
    wrap: false,
    now: null,
  }),
  update: {
    TypedSearch: ($, { text }) =>
      Str.isEmpty(text.trim())
        ? $.evolve({ draft: text, search: "" })
        : $.evolve({ draft: text }).run(WaitForTyping.make({ text })),
    PausedTyping: ($, { text }) =>
      text === $.model.draft ? $.evolve({ search: text.trim() }) : $.model,
    SubmittedSearch: ($) => $.evolve({ search: $.model.draft.trim() }),
    ClickedLevel: ($, { level, clickCount }) => {
      const { levels } = $.model;
      const before = clickCount < 2 ? levels : $.model.before;
      const counts = retainedQueryValue($.queries.logs)?.pages[0]?.counts ?? null;
      const available = LOG_LEVELS.filter((each) => isAvailable(each, levels, counts));
      return $.evolve({
        before,
        levels: levelsAfterClick({ levels, before, level, clickCount, available }),
      });
    },
    ClickedWrap: ($) => {
      const wrap = !$.model.wrap;
      return $.evolve({ wrap }).run(SaveLogWrapping.make({ wrap }).pipe(Command.asNoop));
    },
    LearnedWrap: ($, { wrap }) => $.evolve({ wrap }),
    Ticked: ($, { now }) => $.evolve({ now }),
    ClickedRefresh: ($) => $.reset("logs"),
    ClickedEverything: ($) =>
      $.evolve({ draft: "", search: "", levels: LOG_LEVELS, before: LOG_LEVELS }),
    ReachedEnd: ($, { visible }) => (visible ? $.loadMore("logs") : $.model),
    ClickedOlder: ($) => $.loadMore("logs"),
  },
  subscriptions: () => [
    Subscription.make(
      "wrap",
      Stream.unwrap(Effect.map(LogWrapping, ({ current }) => current)).pipe(
        Stream.map((wrap) => Message.LearnedWrap({ wrap })),
      ),
    ),
    Subscription.make(
      "clock",
      Stream.map(ticks, (now) => Message.Ticked({ now })),
    ),
  ],
  view: (h, { draft, search, levels, wrap, now }) => {
    const { logs } = h.queries;
    const read = retainedQueryValue(logs);
    const refreshing = logs.waiting && read?.more._tag !== "Loading";
    const filtered = isFilteredLog(levels, search);
    return Pane(h).children(
      PaneBar(
        h,
        "sticky top-screen z-10 log-bar min-w-0 bg-card phone:flex-wrap phone:bg-background",
      ).children(
        h.form
          .class(
            "min-w-0 flex-1 phone:basis-full phone:pointer-coarse:mr-1.5 desk:mr-auto desk:max-w-sm",
          )
          .attr("role", "search")
          .on("submit", Message.SubmittedSearch(), { preventDefault: true })
          .children(
            FilterField(h, {
              label: "Search the log",
              placeholder: "Search…",
              value: draft,
              onUpdate: (text) => Message.TypedSearch({ text }),
            }),
          ),
        LevelToggles(h, levels, read?.pages[0]?.counts ?? null),
        ToolbarToggle(h, {
          key: "wrap",
          props: {
            label: "Wrap long lines",
            icon: "wrap",
            pressed: wrap,
            className: wrap ? "bg-secondary text-secondary-foreground" : "",
          },
          onEmit: { Pressed: () => Message.ClickedWrap() },
        }),
        ToolbarToggle(h, {
          key: "refresh",
          props: {
            label: "Refresh",
            icon: "refresh",
            iconClass: refreshing ? "animate-spin motion-reduce:animate-none" : "",
            busy: refreshing,
          },
          onEmit: { Pressed: () => Message.ClickedRefresh() },
        }),
      ),
      h.div.class("contents").children(
        ReadState(h, {
          result: logs,
          what: "the log",
          className: "p-4",
          onRetry: Message.ClickedRefresh(),
          children: ({ pages, more }) => {
            const entries = pages.flatMap((page) => page.entries);
            if (entries.length === 0)
              return [
                EmptyState(h, {
                  icon: "terminal",
                  title: filtered ? "No log lines match" : "No log lines yet",
                  className: "m-4",
                  ...(filtered
                    ? {
                        action: [
                          Button(h, {
                            size: "sm",
                            onPress: Message.ClickedEverything(),
                            children: ["Show every line"],
                          }),
                        ],
                      }
                    : {}),
                }),
              ];
            return [
              h.div.class(cn(refreshing && "opacity-60 transition-opacity")).children(
                h.div.attrs({ role: "list", "aria-label": "Log lines, newest first" }).children(
                  (now === null ? [] : logDaysOf(entries, now)).map((day) =>
                    h.div
                      .key(day.key)
                      .class("relative")
                      .children(
                        day.heading === null
                          ? null
                          : h.div
                              .class(
                                "sticky top-log-bar z-5 flex h-7.5 items-center gap-2 border-b border-l-2 border-b-border border-l-muted-foreground/50 bg-secondary/90 pr-3 pl-2.5 text-2xs backdrop-blur-xs",
                              )
                              .children(
                                Icon(h, "calendar", "size-3.5 text-muted-foreground"),
                                h.span
                                  .class("font-semibold text-foreground")
                                  .children(day.heading.label),
                                h.span.class("text-muted-foreground").children(day.heading.date),
                              ),
                        h.div.class("contents").children(
                          day.rows.map(({ key, entry }) =>
                            h.div
                              .key(key)
                              .attr("role", "listitem")
                              .children(
                                NodeLogLine(h, {
                                  key: `line:${key}`,
                                  props: { entry, search, wrap },
                                }),
                              ),
                          ),
                        ),
                      ),
                  ),
                ),
                more._tag === "End"
                  ? h.p
                      .class("border-t px-3 py-2.5 text-center text-2xs text-muted-foreground")
                      .children("Beginning of the retained log")
                  : more._tag === "Failed"
                    ? h.div
                        .class(
                          "flex items-center justify-center gap-2 border-t px-3 py-2 text-xs text-muted-foreground",
                        )
                        .children(
                          "Could not load older lines.",
                          Button(h, {
                            size: "sm",
                            onPress: Message.ClickedOlder(),
                            children: ["Retry"],
                          }),
                        )
                    : h.div
                        .key(`end:${pages.length}`)
                        .class(
                          "flex h-10 items-center justify-center gap-2 border-t text-2xs text-muted-foreground",
                        )
                        .onMount(
                          HtmlMount.OnScreen({ rootMargin: "240px" }).pipe(
                            Mount.map((visible) => Message.ReachedEnd({ visible })),
                          ),
                        )
                        .children(
                          more._tag === "Loading"
                            ? [Spinner(h, "size-3.5"), "Loading older lines"]
                            : null,
                        ),
              ),
            ];
          },
        }),
      ),
    );
  },
});
