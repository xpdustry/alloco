/** Wire schemas for alerts: conditions alloco noticed that a person should look at. */
import * as Schema from "effect/Schema";

import { Actor } from "./Access.ts";
import { AlertKind, Cursor } from "./Events.ts";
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

/**
 * Where an alert is filed: a place, or a person's own account for what is theirs alone, such as
 * their API tokens.
 */
export const AlertScope = Schema.Union([
  Place,
  Schema.TemplateLiteral(["person:", Ids.PersonId]),
]).annotate({
  identifier: "AlertScope",
  description:
    "A place (`node`, `org:<id>`, `project:<id>`, `unit:<id>`), or `person:<id>` for an alert about the caller's own account, which only they see.",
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
    "One condition on `scope`, about `subject` (a `unit:…`, `volume:…`, `domain:…` or `token:…`). While it stays open, the same condition raised again updates it: `summary`, `detail` and `lastRaisedAt` are the latest, `occurrences` counts them. `acknowledgedAt` says someone has seen it; `resolvedAt` that it ended, by itself or by hand. `summary` names another unit only to a caller who may see it right now, and counts the rest; `detail` names nothing outside `scope`.",
});
export type Alert = typeof Alert.Type;

export const AlertList = Schema.Struct({
  cursor: Cursor,
  alerts: Schema.Array(Alert),
  nextBefore: Schema.NullOr(Ids.AlertId),
}).annotate({
  identifier: "AlertList",
  description:
    "Newest first, only what the caller may read. `nextBefore`, passed as `before`, reads on; `null` when nothing older is left.",
});
export type AlertList = typeof AlertList.Type;
