import { type Access, Alerts, Ids, Runtime } from "@alloco/contract";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { PowerUnit } from "../api/serverCommands.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { paths } from "../navigation/routes.ts";
import { checking, gatesOf } from "../operations/accessChecks.ts";
import { OperationDetail } from "../operations/OperationDetail.ts";
import { dateAndTime } from "../operations/timeWording.ts";
import { Button } from "../ui/Button.ts";
import { plural } from "../ui/format.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { explanationOf } from "./alertExplanations.ts";
import { AcknowledgeAlert, ResolveAlert } from "./alertsApi.ts";
import { unitOf } from "./faultSummary.ts";

const Action = Schema.Literals(["acknowledge", "resolve", "start"]);
type Action = typeof Action.Type;

const DONE: Readonly<Record<Action, string>> = {
  acknowledge: "Notification acknowledged",
  resolve: "Notification resolved",
  start: "Starting the server",
};

const FAILURES: Readonly<Record<Action, string>> = {
  acknowledge: "Could not acknowledge the notification",
  resolve: "Could not resolve the notification",
  start: "Could not start the server",
};

const Server = Schema.Struct({
  unitId: Ids.UnitId,
  projectId: Ids.ProjectId,
  name: Schema.String,
});

const AlertDetailMessage = UiSchema.TaggedEnum({
  ClickedAcknowledge: {},
  ClickedResolve: {},
  ClickedStart: { server: Server },
  SucceededAction: { action: Action },
  FailedAction: { action: Action, problem: Problem },
});

const isPlace = Schema.is(Runtime.Place);

const settling = ({ scope, id }: Alerts.Alert): Access.Check => {
  if (scope === "node") return { action: "node.alerts.update", targets: { resource: id } };
  return isPlace(scope)
    ? { action: "alert.update", targets: { scope, resource: id } }
    : { action: "alert.updateOwn", targets: { resource: id } };
};

const decodeUnitId = Schema.decodeUnknownOption(Ids.UnitId);

const haltedUnit = (alert: Alerts.Alert) =>
  alert.kind === "crash_loop_halted" ? decodeUnitId(unitOf(alert)) : Option.none();

export const AlertDetail = Html.component({
  name: "AlertDetail",
  props: Schema.Struct({
    alert: Alerts.Alert,
    subject: Schema.String,
    server: Schema.NullOr(Server),
  }),
  model: Schema.Struct({ pending: Schema.NullOr(Action) }),
  message: AlertDetailMessage,
  queries: {
    access: {
      query: CheckAccess,
      args: ({ props: { alert } }) =>
        alert.resolvedAt === null
          ? checking([
              settling(alert),
              ...Option.toArray(haltedUnit(alert)).map((unit): Access.Check => ({
                action: "power.start",
                targets: { unit },
              })),
            ])
          : undefined,
    },
  },
}).make({
  init: () => ({ pending: null }),
  update: ($, message) => {
    const alertId = $.props.alert.id;
    const settled = (action: Action) => ({
      onSuccess: () => AlertDetailMessage.SucceededAction({ action }),
      onFailure: (error: unknown) =>
        AlertDetailMessage.FailedAction({ action, problem: problemOf(error) }),
    });
    const idle = $.model.pending === null;
    return AlertDetailMessage.match(message, {
      ClickedAcknowledge: () =>
        idle
          ? $.set({ pending: "acknowledge" }).run(
              AcknowledgeAlert.make({ params: { alertId } }).pipe(
                Command.match(settled("acknowledge")),
              ),
            )
          : $.model,
      ClickedResolve: () =>
        idle
          ? $.set({ pending: "resolve" }).run(
              ResolveAlert.make({ params: { alertId } }).pipe(Command.match(settled("resolve"))),
            )
          : $.model,
      ClickedStart: ({ server }) =>
        idle
          ? $.set({ pending: "start" }).run(
              PowerUnit.make({ ...server, verb: "start" }).pipe(Command.match(settled("start"))),
            )
          : $.model,
      SucceededAction: ({ action }) =>
        $.set({ pending: null }).send(ToastProvider, notice("success", DONE[action])),
      FailedAction: ({ action, problem }) =>
        $.set({ pending: null }).send(ToastProvider, failureNotice(FAILURES[action], problem)),
    });
  },
  view: (h, { pending }) => {
    const { alert, subject, server } = h.props;
    const gate = gatesOf(h.queries.access);
    const settle = gate(0);
    const operationId = decodeOperationId(alert.detail["operation"]);
    const open = alert.resolvedAt === null;
    const facts = [
      `Raised ${dateAndTime(alert.raisedAt)}`,
      alert.occurrences > 1
        ? `${plural(alert.occurrences, "time")}, last ${dateAndTime(alert.lastRaisedAt)}`
        : null,
      alert.acknowledgedAt === null ? null : `Acknowledged ${dateAndTime(alert.acknowledgedAt)}`,
      alert.resolvedAt === null ? null : `Resolved ${dateAndTime(alert.resolvedAt)}`,
    ].filter((fact) => fact !== null);
    return h.div.class("flex min-w-0 flex-col gap-3 px-4 pt-1 pb-4").children(
      h.p
        .class("max-w-prose text-sm text-pretty wrap-anywhere text-foreground/85")
        .children(explanationOf(alert, subject)),
      h.p
        .class("flex flex-wrap gap-x-2.5 text-xs text-muted-foreground tabular-nums")
        .children(facts.map((fact) => h.span.key(fact).children(fact))),
      alert.kind === "backup_failed" && Option.isSome(operationId)
        ? OperationDetail(h, {
            key: "operation",
            props: { operationId: operationId.value },
          })
        : null,
      h.div.class("flex flex-wrap items-center gap-2 empty:hidden").children(
        open && server !== null && alert.kind === "crash_loop_halted" && gate(1).allowed
          ? Button(h, {
              size: "sm",
              variant: "default",
              label: `Start ${server.name}`,
              loading: pending === "start",
              disabled: pending !== null,
              onPress: AlertDetailMessage.ClickedStart({ server }),
              children: [Icon(h, "play"), "Start"],
            })
          : null,
        server === null
          ? null
          : Link(h, paths.server(server.unitId))
              .class(OPEN_LINK)
              .attr("aria-label", `Open ${server.name}`)
              .children("Open"),
        open && alert.kind === "master_key_not_backed_up"
          ? Link(h, `${paths.node("system")}?section=master-key`)
              .class(OPEN_LINK)
              .children("Go to master key")
          : null,
        open &&
          settle.allowed &&
          (alert.kind !== "master_key_not_backed_up" || alert.acknowledgedAt === null)
          ? alert.acknowledgedAt === null
            ? Button(h, {
                size: "sm",
                loading: pending === "acknowledge",
                disabled: pending !== null,
                onPress: AlertDetailMessage.ClickedAcknowledge(),
                children: ["Acknowledge"],
              })
            : Button(h, {
                size: "sm",
                loading: pending === "resolve",
                disabled: pending !== null,
                onPress: AlertDetailMessage.ClickedResolve(),
                children: ["Resolve"],
              })
          : null,
      ),
    );
  },
});

const decodeOperationId = Schema.decodeUnknownOption(Ids.OperationId);

const OPEN_LINK =
  "touch-target relative inline-flex h-7 items-center rounded-md border px-2.5 text-[0.8rem] font-medium focus-ring hover:bg-muted pointer-coarse:h-11";
