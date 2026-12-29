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
  description: "`node`, `org:<id>`, `project:<id>`, `unit:<id>`, or `person:<id>`.",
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
});
export type Alert = typeof Alert.Type;

export const AlertList = Schema.Struct({
  cursor: Cursor,
  alerts: Schema.Array(Alert),
  nextBefore: Schema.NullOr(Ids.AlertId),
}).annotate({
  identifier: "AlertList",
  description: "Newest first. Pass `nextBefore` as `before` for older alerts.",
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
    "Up to 25 open alerts each for account, node and selected org, plus up to 25 org operations needing attention. `unseen` counts all unacknowledged items.",
});
export type Notifications = typeof Notifications.Type;
