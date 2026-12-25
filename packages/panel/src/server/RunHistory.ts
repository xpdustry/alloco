import { Ids, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { RetryReads } from "../api/refetch.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { ListUnitRuns, ReadRunLogs } from "../api/unitRuns.ts";
import { SavedLogs } from "../console/SavedLogs.ts";
import { PagedList } from "../operations/PagedList.ts";
import { Badge } from "../ui/Badge.ts";
import { Button } from "../ui/Button.ts";
import { formatDuration, Uptime } from "../ui/clock.ts";
import { Dialog } from "../ui/Dialog.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { Icon } from "../ui/Icons.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { onUnit, rightsOf } from "../unit-sections/unitRights.ts";
import { describeRun, type RunDescription } from "./runs.ts";

const RunHistoryMessage = UiSchema.TaggedEnum({
  ClickedLogs: { run: Runtime.UnitRun, newest: Schema.Boolean },
  ClosedLogs: {},
  ClickedLoadMore: {},
  ClickedRetry: {},
});
type H = Html.H<typeof RunHistoryMessage.Type>;

const RIGHTS = ["console.read"] as const;

const When = (h: H, run: Runtime.UnitRun) => [
  h.span.children("Started ", RelativeTime(h, { key: "started", props: { at: run.startedAt } })),
  ...(run.exitedAt === null
    ? [
        h.span.children(
          "Up for ",
          Uptime(h, { key: "uptime", props: { since: run.startedAt, long: true } }),
        ),
      ]
    : [
        h.span.children(
          "Ran for ",
          h.span.class("tabular-nums").children(formatDuration(run.startedAt, run.exitedAt)),
        ),
        h.span
          .class("max-sm:hidden")
          .children("Ended ", RelativeTime(h, { key: "ended", props: { at: run.exitedAt } })),
      ]),
];

const RunRow = (
  h: H,
  run: Runtime.UnitRun,
  options: { readonly view: RunDescription; readonly newest: boolean; readonly readsLogs: boolean },
) =>
  h.li
    .key(run.id)
    .class(
      "grid grid-cols-label-value items-center gap-x-4 gap-y-1 px-4 py-3 text-sm sm:grid-cols-run",
    )
    .children(
      h.div
        .class("flex min-w-0 flex-col gap-1")
        .children(
          Badge(h, { variant: options.view.tone, className: "self-start" }).children(
            options.view.label,
          ),
          options.view.detail === null
            ? null
            : h.p.class("text-xs text-muted-foreground").children(options.view.detail),
        ),
      h.div
        .class(
          "col-span-2 row-start-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground sm:col-span-1 sm:col-start-2 sm:row-start-1 sm:justify-end",
        )
        .children(...When(h, run)),
      !options.readsLogs
        ? null
        : run.hasLogs
          ? Button(h, {
              size: "toolbar",
              className: "justify-self-end",
              onPress: RunHistoryMessage.ClickedLogs({ run, newest: options.newest }),
              children: [Icon(h, "terminal"), "Logs"],
            })
          : h.span
              .class("justify-self-end text-xs whitespace-nowrap text-muted-foreground")
              .children("No saved logs"),
    );

const RunHistoryNoDeps = Html.component({
  name: "RunHistory",
  props: Schema.Struct({ unitId: Ids.UnitId }),
  model: Schema.Struct({
    open: Schema.Boolean,
    shown: Schema.NullOr(Schema.Struct({ run: Runtime.UnitRun, newest: Schema.Boolean })),
  }),
  message: RunHistoryMessage,
  queries: {
    runs: { query: ListUnitRuns, args: ({ props }) => ({ unitId: props.unitId }) },
    access: {
      query: CheckAccess,
      args: ({ props }) => ({ checks: onUnit(props.unitId, RIGHTS) }),
    },
  },
}).make({
  init: () => ({ open: false, shown: null }),
  update: {
    ClickedLogs: (_, { run, newest }) => ({ open: true, shown: { run, newest } }),
    ClosedLogs: ($) => $.evolve({ open: false }),
    ClickedLoadMore: ($) => $.loadMore("runs"),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, { open, shown }) => {
    const readsLogs = rightsOf(h.queries.access, RIGHTS)("console.read").allowed;
    const view = shown === null ? null : describeRun(shown.run, !shown.newest);
    return h.div.class("contents").children(
      PagedList(h, {
        read: h.queries.runs,
        what: "runs",
        onRetry: RunHistoryMessage.ClickedRetry(),
        onLoadMore: RunHistoryMessage.ClickedLoadMore(),
        children: (runs) => [
          runs.length === 0
            ? EmptyState(h, { icon: "history", title: "No runs yet" })
            : h.ul
                .class("divide-y divide-border/60")
                .attr("aria-label", "Run history")
                .children(
                  runs.map((run, index) =>
                    RunRow(h, run, {
                      view: describeRun(run, index > 0),
                      newest: index === 0,
                      readsLogs,
                    }),
                  ),
                ),
        ],
      }),
      Dialog(h, {
        key: "logs",
        side: "log",
        open,
        title: "Run logs",
        status:
          view === null
            ? []
            : [Badge(h, { variant: view.tone, className: "shrink-0" }).children(view.label)],
        onClose: RunHistoryMessage.ClosedLogs(),
        body: (dialog) =>
          shown === null || view === null
            ? []
            : [
                dialog
                  .description(
                    h.p.class(
                      "flex shrink-0 flex-wrap items-center gap-x-3 gap-y-0.5 border-b px-4 pb-2 text-xs text-muted-foreground",
                    ),
                  )
                  .key("when")
                  .children(
                    h.span.children(
                      "Started ",
                      RelativeTime(h, { key: "started", props: { at: shown.run.startedAt } }),
                      ...(shown.run.exitedAt === null
                        ? [", still running."]
                        : [
                            ", ended ",
                            RelativeTime(h, { key: "ended", props: { at: shown.run.exitedAt } }),
                            ".",
                          ]),
                    ),
                    view.detail === null ? null : h.span.children(`${view.detail}.`),
                  ),
                SavedLogs(h, {
                  key: shown.run.id,
                  props: { unitId: h.props.unitId, runId: shown.run.id },
                  slots: {
                    start: [
                      h.span
                        .class("flex items-center gap-2 pl-1 text-xs font-medium")
                        .children(Icon(h, "terminal", "size-4 text-muted-foreground"), "Output"),
                    ],
                    detail: null,
                  },
                }),
              ],
      }),
    );
  },
});

export const RunHistory = RunHistoryNoDeps.pipe(
  Component.provide([ListUnitRuns.layerLive, ReadRunLogs.layerLive]),
);
