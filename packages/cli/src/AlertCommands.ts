import { Alerts, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import * as Args from "./CliArgs.ts";
import * as Render from "./CliRender.ts";
import * as Res from "./CliResource.ts";

const SEVERITY_RANK = { critical: 0, warning: 1 } as const;

const mostUrgent = Order.combine(
  Order.mapInput(Order.Number, (alert: Alerts.Alert) => SEVERITY_RANK[alert.severity]),
  Order.mapInput(Order.flip(Order.Number), (alert: Alerts.Alert) =>
    DateTime.toEpochMillis(alert.lastRaisedAt),
  ),
);

const aboutOf = (alert: Alerts.Alert) =>
  alert.scope === alert.subject ? alert.subject : `${alert.subject} in ${alert.scope}`;

const stateOf = (alert: Alerts.Alert, now: DateTime.DateTime) => {
  if (alert.resolvedAt !== null) return `resolved ${Render.age(alert.resolvedAt, now)} ago`;
  return alert.acknowledgedBy === null ? "open" : `acknowledged by ${alert.acknowledgedBy}`;
};

const HEADERS = ["ALERT", "SEVERITY", "KIND", "ABOUT", "COUNT", "AGE", "STATE", "SUMMARY"];

const alertRow = (alert: Alerts.Alert, now: DateTime.DateTime) => [
  alert.id,
  alert.severity,
  alert.kind,
  aboutOf(alert),
  String(alert.occurrences),
  Render.age(alert.lastRaisedAt, now),
  stateOf(alert, now),
  alert.summary,
];

const alertTable = (alerts: ReadonlyArray<Alerts.Alert>, now: DateTime.DateTime, empty: string) =>
  Render.table(
    HEADERS,
    Arr.map(alerts, (alert) => alertRow(alert, now)),
    empty,
  );

const showAlerts = (empty: string) =>
  Render.tableAnswer(
    Alerts.AlertList,
    HEADERS,
    (list) => Arr.sort(list.alerts, mostUrgent),
    alertRow,
    {
      empty,
      footer: (list) => (list.nextBefore === null ? [] : [`(older: --before ${list.nextBefore})`]),
    },
  );

const detailOf = (alert: Alerts.Alert) =>
  Arr.join(
    Arr.map(Object.entries(alert.detail), ([key, value]) => `${key}=${String(value)}`),
    ", ",
  );

const showAlert = Render.fieldsAnswer(Alerts.Alert, (alert, now) => [
  ["alert", alert.id],
  ["kind", alert.kind],
  ["severity", alert.severity],
  ["scope", alert.scope],
  ["subject", alert.subject],
  ["summary", alert.summary],
  ["detail", Render.orDash(detailOf(alert))],
  ["occurrences", `${alert.occurrences} (last ${Render.age(alert.lastRaisedAt, now)} ago)`],
  ["raised", Render.when(alert.raisedAt)],
  [
    "acknowledged",
    alert.acknowledgedAt === null
      ? "-"
      : `${Render.when(alert.acknowledgedAt)} by ${Render.orDash(alert.acknowledgedBy)}`,
  ],
  ["resolved", Render.when(alert.resolvedAt)],
]);

const StateFilter = Schema.Literals(["open", "resolved", "all"]);
const alertArgument = Args.argument("alert", Ids.AlertId, "Alert ID (alr_...)");

const alertList = Command.make(
  "list",
  {
    ...Args.placeFlags,
    state: Args.optFlag("state", StateFilter, "open (default), resolved or all"),
    before: Args.optFlag("before", Ids.AlertId, "Pagination cursor (alr_...)"),
    limit: Args.limit,
  },
  ({ state, before, limit, ...given }) =>
    Effect.gen(function* () {
      const scope = yield* Args.maybePlace(given);
      const chosen = Option.getOrElse(state, () => "open" as const);
      return yield* Calls.read(
        (api) =>
          api.alerts.listAlerts({
            query: {
              ...Args.pickSome({ scope, before, limit }),
              ...(chosen === "all" ? {} : { state: chosen }),
            },
          }),
        showAlerts(chosen === "all" ? "no alerts" : `no ${chosen} alerts`),
      );
    }),
).pipe(
  Command.withDescription(
    "List alerts (what alloco gave up on: a dependency that never became ready, a crash loop, a failed backup or certificate, a volume nearly full), most severe then most recent first; open ones unless --state says otherwise. Narrow with --org, --project, --unit or --node. AGE is since the alert last happened",
  ),
);

const notifications = Res.readCmd(
  "notifications",
  "Show node and account notifications. Add --org to include that organisation's alerts and operations needing attention",
  { org: Args.orgFlag.pipe(Flag.optional) },
  (api, { org }) => api.alerts.getNotifications({ query: Args.some("orgId", org) }),
  Render.answer(Alerts.Notifications, ({ alerts, operations, unseen }, now) => [
    `Needs attention: ${unseen}`,
    ...alertTable(alerts, now, "no open alerts"),
    ...(operations.length === 0
      ? []
      : Render.table(
          ["OPERATION", "KIND", "SCOPE", "AGE"],
          Arr.map(operations, (op) => [op.id, op.kind, op.scope, Render.age(op.createdAt, now)]),
        )),
  ]),
);

const WRITES =
  "Needs power.control where the alert is filed; an alert about the node, node.settings";

const alertAcknowledge = Res.sendCmd(
  "acknowledge",
  `Mark an alert seen by you; it stays open until its cause ends. ${WRITES}`,
  { alert: alertArgument },
  (api, { alert }) => api.alerts.acknowledgeAlert({ params: { alertId: alert } }),
  showAlert,
);

const alertResolve = Res.sendCmd(
  "resolve",
  `Close an alert by hand. A new occurrence raises a new alert. The master key alert closes only when you confirm a saved key. ${WRITES}`,
  { alert: alertArgument },
  (api, { alert }) => api.alerts.resolveAlert({ params: { alertId: alert } }),
  showAlert,
);

export const alert = Res.group("alert", "Read, acknowledge and resolve alerts", [
  alertList,
  notifications,
  alertAcknowledge,
  alertResolve,
]);
