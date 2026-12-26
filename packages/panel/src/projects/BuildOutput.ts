import { Ids } from "@alloco/contract";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { ReadState } from "../account/shared/ReadState.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { LogBar } from "../console/LogBar.ts";
import { keyOf, LogLines, type LogRow } from "../console/LogLines.ts";
import { logsText } from "../console/logSearch.ts";
import {
  applyLog,
  followLogLook,
  initialLog,
  keepLogLook,
  LogAction,
  LogState,
  searchOf,
} from "../console/logState.ts";
import { copiedNotice, CopyText } from "../ui/CopyValue.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { Icon } from "../ui/Icons.ts";
import { EMPTY_BUILD_LOG } from "./buildLogBuffer.ts";
import { WatchBuildLog } from "./projectsRecipesApi.ts";

const Message = UiSchema.TaggedEnum({
  Acted: { action: LogAction },
  ClickedCopy: {},
  SettledCopy: { copied: Schema.Boolean },
  ClickedRetry: {},
});

const NO_LINES = EMPTY_BUILD_LOG.lines;

/** What a build prints, followed while it runs. */
const WatchAgain = Command.make("WatchAgain", { args: { buildId: Ids.BuildId } }, (args) =>
  WatchBuildLog.invalidate(args),
);

export const BuildOutput = Html.component({
  name: "BuildOutput",
  props: Schema.Struct({ buildId: Ids.BuildId, live: Schema.Boolean }),
  model: Schema.Struct({ log: LogState }),
  message: Message,
  queries: {
    output: { query: WatchBuildLog, args: ({ props }) => ({ buildId: props.buildId }) },
  },
}).make({
  init: () => ({ log: initialLog }),
  subscriptions: () => followLogLook((action) => Message.Acted({ action })),
  update: {
    Acted: ($, { action }) => {
      const log = applyLog(
        $.model.log,
        action,
        retainedQueryValue($.queries.output)?.lines ?? NO_LINES,
      );
      const keep = keepLogLook(log, action);
      const next = $.set({ log });
      return keep === null ? next : next.run(keep.pipe(Command.asNoop));
    },
    ClickedCopy: ($) =>
      $.run(
        CopyText.make({
          text: Redacted.make(logsText(retainedQueryValue($.queries.output)?.lines ?? NO_LINES)),
        }).pipe(Command.map((copied) => Message.SettledCopy({ copied }))),
      ),
    SettledCopy: ($, { copied }) => $.send(ToastProvider, copiedNotice("Logs", copied)),
    ClickedRetry: ($) => $.run(WatchAgain.make({ buildId: $.props.buildId }).pipe(Command.asNoop)),
  },
  view: (h, { log }) => {
    const { output } = h.queries;
    const { live } = h.props;
    const lines = retainedQueryValue(output)?.lines ?? NO_LINES;
    const search = searchOf(lines, log);
    return h.div.class("flex min-h-0 flex-1 flex-col").children(
      LogBar(h, {
        key: "bar",
        props: {
          look: { wrap: log.wrap, stamps: false },
          timed: false,
          query: log.query,
          caption: search.caption,
          canStep: search.current !== undefined,
          empty: lines.length === 0,
          follow: live ? log.follow : null,
          pinned: null,
        },
        onEmit: {
          Acted: ({ action }) => Message.Acted({ action }),
          Asked: () => Message.ClickedCopy(),
        },
        slots: {
          start: [
            h.span
              .class("flex items-center gap-2 pl-1 text-xs font-medium")
              .children(Icon(h, "terminal", "size-4 text-muted-foreground"), "Build log"),
          ],
        },
      }),
      ReadState(h, {
        result: output,
        what: "the build log",
        className: "m-4",
        onRetry: Message.ClickedRetry(),
        untracked: true,
        children: (read) => {
          const rows = read.lines.map((line): LogRow => ({ kind: "line", line }));
          return [
            read.trimmed > 0 || (read.lines[0]?.seq ?? 1) > 1
              ? h.p
                  .key("cut")
                  .class("shrink-0 border-b px-4 py-1 text-xs text-muted-foreground")
                  .children(
                    `Showing the latest ${rows.length.toLocaleString("en")} ${rows.length === 1 ? "line" : "lines"}.`,
                  )
              : null,
            LogLines(h, {
              label: "Build output",
              rows,
              keys: rows.map(keyOf),
              state: { ...log, stamps: false },
              search,
              on: (action) => Message.Acted({ action }),
              empty: [
                EmptyState(h, {
                  icon: "terminal",
                  title: read.done ? "No build output" : "Starting build…",
                  className: "font-sans",
                }),
              ],
              className: "flex-1 overflow-hidden bg-background text-foreground",
            }),
          ];
        },
      }),
    );
  },
});
