import { Alerts, Ids, Runtime } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { ChoiceField } from "../operations/ChoiceField.ts";
import { OperationDetail } from "../operations/OperationDetail.ts";
import { ListOperations } from "../operations/operationsApi.ts";
import { PagedList } from "../operations/PagedList.ts";
import { placeById, placeQueries, type Places, placesOf } from "../operations/placeChoices.ts";
import { PlaceField } from "../operations/PlaceField.ts";
import { dateAndTime } from "../operations/timeWording.ts";
import { Badge } from "../ui/Badge.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Card } from "../ui/Card.ts";
import { cn } from "../ui/cn.ts";
import { Disclosure } from "../ui/Disclosure.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { Icon } from "../ui/Icons.ts";
import { NoMatch } from "../ui/NoMatch.ts";
import { Page } from "../ui/Page.ts";
import { Viewport } from "../ui/Viewport.ts";
import { AlertDetail } from "./AlertDetail.ts";
import { ListAlerts } from "./alertsApi.ts";
import {
  alertFault,
  type Fault,
  GROUP_LABELS,
  grouped,
  operationFault,
  unitOf,
} from "./faultSummary.ts";

const SeverityChoice = Schema.Literals(["all", ...Alerts.AlertSeverity.literals]);

const STATES = [
  { value: "open", label: "Active" },
  { value: "resolved", label: "Resolved" },
] as const;

const SEVERITIES = [
  { value: "all", label: "Any severity" },
  { value: "critical", label: "Critical" },
  { value: "warning", label: "Warning" },
] as const;

const AlertsCenterMessage = UiSchema.TaggedEnum({
  PickedState: { state: Alerts.AlertState },
  PickedSeverity: { severity: SeverityChoice },
  PickedPlace: { place: Schema.NullOr(Runtime.Place) },
  ToggledFault: { key: Schema.String, open: Schema.Boolean },
  ClickedClear: {},
  ClickedLoadMore: {},
  ClickedRetry: {},
});
type AlertsCenterMessage = typeof AlertsCenterMessage.Type;

type H = Html.H<AlertsCenterMessage>;

const isUnitId = Schema.is(Ids.UnitId);
const isProjectId = Schema.is(Ids.ProjectId);

const serverOf = (alert: Alerts.Alert, places: Places) => {
  const unitId = unitOf(alert);
  const known = unitId === null ? null : placeById(places, unitId);
  return known !== null && isUnitId(known.id) && isProjectId(known.project)
    ? { unitId: known.id, projectId: known.project, name: known.name }
    : null;
};

const TILES = {
  critical: "bg-destructive/15 text-destructive-foreground",
  warning: "bg-warning/15 text-warning-foreground",
} as const;

const FaultRow = (h: H, fault: Fault, places: Places, open: boolean) => {
  const { alert, operation } = fault;
  return h.li.key(fault.key).children(
    Disclosure(h, {
      key: fault.key,
      open,
      onToggle: (next) => AlertsCenterMessage.ToggledFault({ key: fault.key, open: next }),
      summary: [
        h.span
          .class("flex min-w-0 items-center gap-3")
          .children(
            h.span
              .class(
                cn(
                  "grid size-8 shrink-0 place-items-center rounded-md",
                  alert !== null && alert.resolvedAt !== null
                    ? "bg-muted text-muted-foreground"
                    : TILES[fault.severity],
                ),
              )
              .children(Icon(h, fault.icon)),
            h.span
              .class("flex min-w-0 flex-1 flex-col gap-0.5")
              .children(
                h.span
                  .class("text-sm font-normal wrap-anywhere")
                  .children(h.span.class("font-medium").children(fault.subject), ` ${fault.what}`),
                h.span
                  .class(
                    "flex flex-wrap gap-x-2.5 text-xs font-normal text-muted-foreground tabular-nums",
                  )
                  .children(
                    h.span.children(fault.severity === "critical" ? "Critical" : "Warning"),
                    fault.place === null ? null : h.span.children(fault.place),
                    h.span.children(dateAndTime(fault.at)),
                  ),
              ),
            alert !== null && alert.acknowledgedAt !== null && alert.resolvedAt === null
              ? Badge(h, { variant: "secondary" }).children("Acknowledged")
              : null,
          ),
      ],
      children: [
        alert !== null
          ? AlertDetail(h, {
              key: fault.key,
              props: { alert, subject: fault.subject, server: serverOf(alert, places) },
            })
          : operation !== null
            ? h.div
                .class("px-4 pt-1 pb-4")
                .children(
                  OperationDetail(h, { key: fault.key, props: { operationId: operation.id } }),
                )
            : null,
      ],
    }),
  );
};

const NOTHING = {
  open: {
    title: "Nothing needs attention",
    description: "Halted servers, failed backups and stuck operations show up here.",
  },
  resolved: {
    title: "No resolved notifications",
    description: "Notifications stay here for a while after they are resolved.",
  },
} as const;

export const AlertsCenter = Html.component({
  name: "AlertsCenter",
  props: Schema.Struct({ scope: Schema.NullOr(Runtime.Place) }),
  model: Schema.Struct({
    state: Alerts.AlertState,
    severity: SeverityChoice,
    place: Schema.NullOr(Runtime.Place),
    opened: Schema.Array(Schema.String),
  }),
  message: AlertsCenterMessage,
  queries: {
    ...placeQueries,
    alerts: {
      query: ListAlerts,
      args: ({ props, model }) => ({ scope: model.place ?? props.scope, state: model.state }),
    },
    stuck: {
      query: ListOperations,
      args: ({ props, model }) =>
        model.state === "open"
          ? { scope: model.place ?? props.scope, state: "needs_attention" as const }
          : undefined,
    },
  },
}).make({
  init: () => ({ state: "open" as const, severity: "all" as const, place: null, opened: [] }),
  update: {
    PickedState: ($, { state }) => $.evolve({ state, opened: [] }),
    PickedSeverity: ($, { severity }) => $.evolve({ severity }),
    PickedPlace: ($, { place }) => $.evolve({ place }),
    ToggledFault: ($, { key, open }) =>
      $.evolve({
        opened: (opened) => (open ? [...opened, key] : opened.filter((each) => each !== key)),
      }),
    ClickedClear: ($) => $.evolve({ severity: "all", place: null }),
    ClickedLoadMore: ($) => $.loadMore("alerts"),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, model) => {
    const places = placesOf(h.queries);
    const { stuck } = h.queries;
    const operations =
      model.state === "open"
        ? (retainedQueryValue(stuck)?.items ?? []).map((operation) =>
            operationFault(operation, places),
          )
        : [];
    const filtered = model.severity !== "all" || model.place !== null;
    return h.div.class("flex min-w-0 flex-col gap-3").children(
      h.div
        .class("grid gap-3 sm:flex sm:flex-wrap")
        .attrs({ role: "search", "aria-label": "Filter notifications" })
        .children(
          ChoiceField(h, {
            key: "state",
            label: "Notification status",
            className: "sm:w-40",
            value: model.state,
            choices: STATES,
            onPick: (state) => AlertsCenterMessage.PickedState({ state }),
          }),
          ChoiceField(h, {
            key: "severity",
            label: "Severity",
            className: "sm:w-40",
            value: model.severity,
            choices: SEVERITIES,
            onPick: (severity) => AlertsCenterMessage.PickedSeverity({ severity }),
          }),
          PlaceField(h, {
            places,
            within: h.props.scope,
            place: model.place,
            onPick: (place) => AlertsCenterMessage.PickedPlace({ place }),
          }),
        ),
      model.state === "open" && AsyncResult.isFailure(stuck)
        ? ProblemBanner(h, {
            title: "Could not load the operations that need attention",
            error: stuck.cause,
            retry: { onPress: AlertsCenterMessage.ClickedRetry(), pending: stuck.waiting },
          })
        : null,
      Card(h).children(
        PagedList(h, {
          read: h.queries.alerts,
          what: "notifications",
          onRetry: AlertsCenterMessage.ClickedRetry(),
          onLoadMore: AlertsCenterMessage.ClickedLoadMore(),
          children: (alerts) => {
            const faults = [
              ...alerts.map((alert) => alertFault(alert, places)),
              ...operations,
            ].filter(({ severity }) => model.severity === "all" || severity === model.severity);
            return [
              faults.length === 0
                ? filtered
                  ? NoMatch(h, {
                      title: "No matching notifications",
                      clear: "Clear filters",
                      onClear: AlertsCenterMessage.ClickedClear(),
                    })
                  : EmptyState(h, {
                      icon: "success",
                      ...NOTHING[model.state],
                      className: "py-12",
                    })
                : null,
              ...grouped(faults).map(({ group, rows }) =>
                h.section
                  .key(group)
                  .class("not-first:border-t")
                  .attr("aria-labelledby", h.id(group))
                  .children(
                    h.h2
                      .id(h.id(group))
                      .class("px-4 pt-3 pb-1 text-xs font-medium text-muted-foreground")
                      .children(GROUP_LABELS[group]),
                    h.ul
                      .class("divide-y")
                      .children(
                        rows.map((fault) =>
                          FaultRow(h, fault, places, model.opened.includes(fault.key)),
                        ),
                      ),
                  ),
              ),
            ];
          },
        }),
      ),
    );
  },
});

export const AlertsCenterScreen = Html.component({
  name: "AlertsCenterScreen",
  props: Schema.Struct({ scope: Schema.NullOr(Runtime.Place) }),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
  reads: { viewport: Viewport },
}).make({
  init: () => ({}),
  update: {},
  view: (h) =>
    Page(h, {
      shell: h.reads.viewport.shell,
      title: "Notifications",
      children: [AlertsCenter(h, { key: "center", props: { scope: h.props.scope } })],
    }),
});
