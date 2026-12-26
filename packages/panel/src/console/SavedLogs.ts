import { Ids, type Runtime } from "@alloco/contract";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { ReadState } from "../account/shared/ReadState.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { ReadRunLogs } from "../api/unitRuns.ts";
import { logsNotice } from "../server/runs.ts";
import { copiedNotice, CopyText } from "../ui/CopyValue.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { LogBar } from "./LogBar.ts";
import { keyOf, LogLines, type LogRow } from "./LogLines.ts";
import { logsText } from "./logSearch.ts";
import {
  applyLog,
  followLogLook,
  initialLog,
  keepLogLook,
  LogAction,
  LogState,
  searchOf,
} from "./logState.ts";

const SavedLogsMessage = UiSchema.TaggedEnum({
  Acted: { action: LogAction },
  ClickedCopy: {},
  SettledCopy: { copied: Schema.Boolean },
  ClickedRetry: {},
});

const ReadLogsAgain = Command.make(
  "ReadLogsAgain",
  { args: { unitId: Ids.UnitId, runId: Ids.RunId } },
  (params) => ReadRunLogs.invalidate({ params, query: {} }),
);

const NO_LINES: Runtime.RunLogs["lines"] = [];

const cutNotice = (shown: number) =>
  `Showing the last ${shown} ${shown === 1 ? "line" : "lines"}. Earlier output was truncated or pruned.`;

/** The output a finished run left, with the tools to read it. */
export const SavedLogs = Html.component({
  name: "SavedLogs",
  props: Schema.Struct({ unitId: Ids.UnitId, runId: Ids.RunId }),
  model: Schema.Struct({ log: LogState }),
  message: SavedLogsMessage,
  slots: ["start", "detail"],
  queries: {
    logs: { query: ReadRunLogs, args: ({ props }) => ({ params: { ...props }, query: {} }) },
  },
}).make({
  init: () => ({ log: initialLog }),
  subscriptions: () => followLogLook((action) => SavedLogsMessage.Acted({ action })),
  update: {
    Acted: ($, { action }) => {
      const log = applyLog(
        $.model.log,
        action,
        retainedQueryValue($.queries.logs)?.lines ?? NO_LINES,
      );
      const keep = keepLogLook(log, action);
      const next = $.set({ log });
      return keep === null ? next : next.run(keep.pipe(Command.asNoop));
    },
    ClickedCopy: ($) =>
      $.run(
        CopyText.make({
          text: Redacted.make(logsText(retainedQueryValue($.queries.logs)?.lines ?? NO_LINES)),
        }).pipe(Command.map((copied) => SavedLogsMessage.SettledCopy({ copied }))),
      ),
    SettledCopy: ($, { copied }) => $.send(ToastProvider, copiedNotice("Logs", copied)),
    ClickedRetry: ($) => $.run(ReadLogsAgain.make($.props).pipe(Command.asNoop)),
  },
  view: (h, { log }) => {
    const { logs } = h.queries;
    const lines = retainedQueryValue(logs)?.lines ?? NO_LINES;
    const search = searchOf(lines, log);
    return h.div.class("flex min-h-0 flex-1 flex-col").children(
      LogBar(h, {
        key: "bar",
        props: {
          look: { wrap: log.wrap, stamps: log.stamps },
          timed: true,
          query: log.query,
          caption: search.caption,
          canStep: search.current !== undefined,
          empty: lines.length === 0,
          follow: null,
          pinned: null,
        },
        onEmit: {
          Acted: ({ action }) => SavedLogsMessage.Acted({ action }),
          Asked: () => SavedLogsMessage.ClickedCopy(),
        },
        slots: { start: h.slots.start },
      }),
      h.slots.detail,
      ReadState(h, {
        result: logs,
        what: "the run's output",
        className: "m-4",
        onRetry: SavedLogsMessage.ClickedRetry(),
        untracked: true,
        children: (read) => {
          const notice = logsNotice(read);
          if (notice?.kind === "aged_out")
            return [
              EmptyState(h, {
                icon: "history",
                title: "Logs no longer available",
                description: "Older console output has been pruned from the buffer.",
              }),
            ];
          if (notice?.kind === "silent")
            return [EmptyState(h, { icon: "terminal", title: "No output recorded for this run" })];
          const rows = read.lines.map((line): LogRow => ({ kind: "line", line }));
          return [
            notice?.kind === "cut"
              ? h.p
                  .key("cut")
                  .class("shrink-0 border-b px-4 py-1 text-xs text-muted-foreground")
                  .children(cutNotice(notice.shown))
              : null,
            LogLines(h, {
              label: "Run output",
              rows,
              keys: rows.map(keyOf),
              state: log,
              search,
              on: (action) => SavedLogsMessage.Acted({ action }),
              empty: [],
              className: "flex-1 overflow-hidden bg-background",
            }),
          ];
        },
      }),
    );
  },
});
