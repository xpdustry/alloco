import * as Schema from "effect/Schema";

import { Actor } from "./Access.ts";
import { AlertKind, Cursor, EventScope } from "./Events.ts";
import * as Ids from "./Ids.ts";
import { Place } from "./Runtime.ts";
import { listingChoices } from "./Scalars.ts";

export { AlertKind };

export const AlertSeverity = Schema.Literals(["warning", "critical"]).annotate({
  identifier: "AlertSeverity",
});
export type AlertSeverity = typeof AlertSeverity.Type;

export const AlertState = Schema.Literals(["open", "resolved"])
  .annotate({
    identifier: "AlertState",
  })
  .pipe(listingChoices);
export type AlertState = typeof AlertState.Type;

export const AlertScope = Schema.Union([
  Place,
  Schema.TemplateLiteral(["person:", Ids.PersonId]),
]).annotate({
  identifier: "AlertScope",
  description:
    "Resource scope (`node`, `org:<id>`, `project:<id>`, `unit:<id>`), or `person:<id>` for personal account alerts visible only to that user.",
});
export type AlertScope = typeof AlertScope.Type;

const Detail = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]),
);

export const Alert = Schema.Struct({
  id: Ids.AlertId,
  kind: AlertKind,
  severity: AlertSeverity,
  scope: AlertScope,
  subject: Schema.String,
  summary: Schema.String,
  detail: Detail,
  occurrences: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  raisedAt: Schema.DateTimeUtcFromString,
  lastRaisedAt: Schema.DateTimeUtcFromString,
  acknowledgedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  acknowledgedBy: Schema.NullOr(Actor),
  resolvedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({
  identifier: "Alert",
  description:
    "Alert on `scope` about `subject` (`node`, `unit:…`, `volume:…`, `domain:…`, or `token:…`). Repeated occurrences while open update `summary`, `detail`, and `lastRaisedAt` and increment `occurrences`. `acknowledgedAt` marks operator review; `resolvedAt` marks resolution. `summary` only names other units the caller can view and summarizes hidden ones by count; `detail` never exposes resources outside `scope`.",
});
export type Alert = typeof Alert.Type;

export const AlertList = Schema.Struct({
  cursor: Cursor,
  alerts: Schema.Array(Alert),
  nextBefore: Schema.NullOr(Ids.AlertId),
}).annotate({
  identifier: "AlertList",
  description:
    "Alerts visible to the caller, newest first. Pass `nextBefore` as `before` to fetch older alerts; `null` means there are no more.",
});
export type AlertList = typeof AlertList.Type;

export const NotificationOperation = Schema.Struct({
  id: Ids.OperationId,
  kind: Schema.String,
  scope: EventScope,
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({ identifier: "NotificationOperation" });
export type NotificationOperation = typeof NotificationOperation.Type;

export const Notifications = Schema.Struct({
  cursor: Cursor,
  alerts: Schema.Array(Alert),
  operations: Schema.Array(NotificationOperation),
  unseen: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}).annotate({
  identifier: "Notifications",
  description:
    "Up to 25 open alerts each for the account, node and selected organisation, plus up to 25 organisation operations needing attention. Unseen counts all unacknowledged alerts and operations needing attention, including those outside these limits. An outstanding master key reminder is always included for administrators who can save it.",
});
export type Notifications = typeof Notifications.Type;
