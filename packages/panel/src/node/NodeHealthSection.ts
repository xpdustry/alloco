import type { Access, Catalog, System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { gateOf } from "../account/shared/accessGates.ts";
import { GetNodeHealth, GetSystemUpdate } from "../account/shared/accountOrgNodeApi.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { TitledGroup } from "../account/shared/TitledGroup.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { paths } from "../navigation/routes.ts";
import { PlainButton } from "../ui/Button.ts";
import { FoldContent, Folding } from "../ui/Fold.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { RecheckNodeHealth } from "./nodeCommands.ts";
import {
  countChecks,
  HEALTH_LOOKS,
  healthSummaryOf,
  LAST_UPDATE,
  updateLabel,
} from "./nodeHealthReport.ts";

type Check = Catalog.NodeHealthCheck;

const NodeHealthMessage = UiSchema.TaggedEnum({
  ClickedRecheck: {},
  SucceededRecheck: {},
  FailedRecheck: { problem: Problem },
  Folded: { id: Schema.String, open: Schema.Boolean },
  ClickedRetry: {},
});
const Message = NodeHealthMessage;
type Message = typeof Message.Type;

const RECHECK: Access.Check = { action: "node.settings.update", targets: {} };

const VERDICT_LOOKS = {
  warn: "bg-warning-surface text-warning-foreground",
  ok: "bg-success/12 text-success-foreground",
  idle: "bg-muted text-muted-foreground",
} as const;

const StatusMark = (h: Html.H<Message>, status: Catalog.HealthStatus) => {
  const { icon, tint, word } = HEALTH_LOOKS[status];
  return h.span
    .class("mt-0.5 flex shrink-0", tint)
    .children(Icon(h, icon), h.span.class("sr-only").children(word));
};

const Observed = (h: Html.H<Message>, { id, ranAt }: Check) =>
  h.span
    .class("text-xs font-normal text-muted-foreground")
    .children(
      h.span.class("sr-only").children("Checked "),
      RelativeTime(h, { key: `ran:${id}`, props: { at: ranAt } }),
    );

const Fold = <const T extends View.Children<Message>, const C extends View.Children<Message>>(
  h: Html.H<Message>,
  options: {
    readonly id: string;
    readonly open: boolean;
    readonly trigger: string;
    readonly summary: T;
    readonly children: C;
  },
) =>
  Folding(h, {
    key: options.id,
    open: options.open,
    onToggle: (open) => Message.Folded({ id: options.id, open }),
    view: (fold) =>
      fold
        .root(h.div)
        .children(
          fold.trigger(PlainButton(h).class(options.trigger)).children(options.summary),
          FoldContent(h, fold, options.children),
        ),
  });

const Fix = (h: Html.H<Message>, { id, fix }: Check, opened: ReadonlyArray<string>) =>
  fix === null
    ? null
    : Fold(h, {
        id: `fix:${id}`,
        open: opened.includes(`fix:${id}`),
        trigger:
          "group/fix touch-target relative -ml-1.5 inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-muted-foreground focus-ring transition-colors select-none hover:bg-accent hover:text-foreground data-panel-open:text-foreground pointer-coarse:h-11",
        summary: [
          Icon(
            h,
            "chevronRight",
            "size-3.5 transition-transform duration-200 ease-panel group-data-panel-open/fix:rotate-90 motion-reduce:transition-none",
          ),
          "How to fix",
        ],
        children: [
          h.p
            .class(
              "mt-1.5 border-l-2 border-border pl-3 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground",
            )
            .children(fix),
        ],
      });

const ProblemRow = (h: Html.H<Message>, check: Check, opened: ReadonlyArray<string>) =>
  h.li
    .key(check.id)
    .class("flex gap-3 px-4 py-3 wrap-anywhere")
    .children(
      StatusMark(h, check.status),
      h.div
        .class("flex min-w-0 flex-1 flex-col gap-1")
        .children(
          h.p
            .class("flex flex-wrap items-baseline justify-between gap-x-2 text-sm font-medium")
            .children(check.title, Observed(h, check)),
          h.p.class("text-sm text-muted-foreground").children(check.effect),
          h.p.class("text-xs text-muted-foreground").children(check.found),
          Fix(h, check, opened),
        ),
    );

const UpdateRow = (
  h: Html.H<Message>,
  status: System.SystemUpdateStatus,
  record: System.SystemUpdateRecord,
) => {
  const settled = record.stage === "done" || record.stage === "rolled_back";
  const restart = record.kind === "restart";
  const way = status.needsRecovery
    ? "View recovery steps"
    : restart
      ? "View node settings"
      : "View updates";
  return h.li
    .key(LAST_UPDATE)
    .class("flex items-start gap-3 px-4 py-3")
    .children(
      StatusMark(
        h,
        status.needsRecovery ? "degraded" : record.stage === "done" ? "pass" : "report",
      ),
      h.div.class("min-w-0 flex-1 space-y-1 text-sm wrap-anywhere").children(
        h.p
          .class("flex flex-wrap items-baseline gap-x-2 font-medium")
          .children(
            h.span(updateLabel(status, record)),
            h.span
              .class("text-xs font-normal text-muted-foreground")
              .children(RelativeTime(h, { key: "last-update", props: { at: record.updatedAt } })),
          ),
        settled
          ? null
          : h.p
              .class("text-muted-foreground")
              .children(
                `Scheduled backups resume once the ${restart ? "restart" : "update"} finishes or rolls back.`,
              ),
        record.failure === null
          ? null
          : h.p.class("text-destructive-foreground").children(record.failure),
        Link(h, paths.node("system"))
          .class(
            "inline-flex min-h-7 items-center gap-1 rounded text-xs font-medium focus-ring hover:underline pointer-coarse:min-h-11",
          )
          .children(way, Icon(h, "chevronRight", "size-3.5")),
      ),
    );
};

const CheckGroup = (
  h: Html.H<Message>,
  options: {
    readonly status: "pass" | "unknown";
    readonly label: string;
    readonly checks: ReadonlyArray<Check>;
    readonly opened: ReadonlyArray<string>;
  },
) => {
  const { status, label, checks, opened } = options;
  return checks.length === 0
    ? null
    : h.li.key(status).children(
        Fold(h, {
          id: `group:${status}`,
          open: opened.includes(`group:${status}`),
          trigger:
            "group/ok flex w-full items-center gap-3 px-4 py-3 text-left text-sm focus-ring-inset transition-colors hover:bg-accent/40 focus-visible:bg-accent/40 pointer-coarse:min-h-11",
          summary: [
            StatusMark(h, status),
            h.span.class("mr-auto tabular-nums").children(label),
            Icon(
              h,
              "chevronDown",
              "text-muted-foreground transition-transform duration-200 ease-panel group-data-panel-open/ok:rotate-180 motion-reduce:transition-none",
            ),
          ],
          children: [
            h.ul.class("divide-y divide-border/60 border-t border-border/60").children(
              checks.map((check) =>
                h.li
                  .key(check.id)
                  .class(
                    "grid grid-cols-label-value items-baseline gap-x-3 gap-y-0.5 py-2.5 pr-4 pl-11 text-xs wrap-anywhere lg:grid-cols-6",
                  )
                  .children(
                    h.span.class("font-medium lg:col-span-2").children(check.title),
                    h.span
                      .class(
                        "min-w-0 text-muted-foreground max-lg:col-span-2 max-lg:row-start-2 lg:col-span-3",
                      )
                      .children(check.found),
                    Observed(h, check),
                    status === "unknown" && check.fix !== null
                      ? h.div.class("col-span-full").children(Fix(h, check, opened))
                      : null,
                  ),
              ),
            ),
          ],
        }),
      );
};

const Report = (
  h: Html.H<Message>,
  checks: ReadonlyArray<Check>,
  update: System.SystemUpdateStatus | null,
  opened: ReadonlyArray<string>,
) => {
  const { problems, unknown, passed, total, verdict, oldest } = healthSummaryOf(checks, update);
  const record = update?.record ?? null;
  return [
    h.div
      .class("flex items-center gap-3 px-4 py-3.5")
      .children(
        h.span
          .class(
            "grid size-9 shrink-0 place-items-center rounded-lg [&_svg]:size-5",
            VERDICT_LOOKS[verdict.tone],
          )
          .attr("aria-hidden", "true")
          .children(Icon(h, verdict.icon)),
        h.div
          .class("min-w-0")
          .children(
            h.p.class("text-base font-semibold").children(verdict.words),
            oldest === null
              ? null
              : h.p
                  .class("text-xs text-muted-foreground")
                  .children(
                    `${passed.length} of ${total} passed, oldest result `,
                    RelativeTime(h, { key: "oldest", props: { at: oldest } }),
                  ),
          ),
      ),
    h.ul.class("divide-y divide-border/60 border-t border-border/60 empty:hidden").children(
      problems.map((check) =>
        check.id === LAST_UPDATE && update !== null && record !== null
          ? UpdateRow(h, update, record)
          : ProblemRow(h, check, opened),
      ),
      CheckGroup(h, {
        status: "unknown",
        label: `${countChecks(unknown.length)} to run again`,
        checks: unknown,
        opened,
      }),
      CheckGroup(h, {
        status: "pass",
        label: `${countChecks(passed.length)} passed`,
        checks: passed,
        opened,
      }),
    ),
  ];
};

export const NodeHealthSection = Html.component({
  name: "NodeHealthSection",
  model: Schema.Struct({ checking: Schema.Boolean, opened: Schema.Array(Schema.String) }),
  message: Message,
  queries: {
    health: { query: GetNodeHealth, args: () => ({}) },
    update: { query: GetSystemUpdate, args: () => ({}) },
    gates: { query: CheckAccess, args: () => ({ checks: [RECHECK] }) },
  },
}).make({
  init: () => ({ checking: false, opened: [] }),
  update: {
    ClickedRecheck: ($) =>
      $.model.checking
        ? $.model
        : $.evolve({ checking: true }).run(
            RecheckNodeHealth.make({}).pipe(
              Command.match({
                onSuccess: () => Message.SucceededRecheck(),
                onFailure: (error) => Message.FailedRecheck({ problem: problemOf(error) }),
              }),
            ),
          ),
    SucceededRecheck: ($) =>
      $.evolve({ checking: false }).send(ToastProvider, notice("success", "Health checks updated")),
    FailedRecheck: ($, { problem }) =>
      $.evolve({ checking: false }).send(
        ToastProvider,
        failureNotice("Could not run the checks", problem),
      ),
    Folded: ($, { id, open }) =>
      $.evolve({
        opened: (opened) => (open ? [...opened, id] : opened.filter((each) => each !== id)),
      }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, { checking, opened }) =>
    TitledGroup(h, {
      id: h.id("health"),
      icon: "pulse",
      title: "Health",
      actions: [
        GatedButton(h, {
          key: "recheck",
          props: {
            label: "Run checks",
            icon: "restart",
            gate: gateOf(h.queries.gates, RECHECK),
            loading: checking,
          },
          onEmit: { Pressed: () => Message.ClickedRecheck() },
        }),
      ],
      children: ReadState(h, {
        result: h.queries.health,
        what: "the health checks",
        className: "p-4",
        onRetry: Message.ClickedRetry(),
        children: ({ report }) =>
          Report(h, report.checks, retainedQueryValue(h.queries.update), opened),
      }),
    }),
});
