/**
 * The alert rows: one open alert per `(kind, subject)`, raised and resolved inside the caller's
 * transaction, which publishes the returned events on commit.
 */
import { Access, Alerts, Ids } from "@alloco/contract";
import { alertChanged as changed } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Statement } from "effect/sql";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

type Detail = Alerts.Alert["detail"];

const encodeDetail = Schema.encodeEffect(Schema.fromJsonString(Alerts.Alert.fields.detail));

export interface Raised {
  readonly kind: Alerts.AlertKind;
  readonly severity: Alerts.AlertSeverity;
  readonly scope: Alerts.AlertScope;
  /** What the condition is about (`unit:…`, `volume:…`, `domain:…`, `token:…`): one open alert per kind and subject. */
  readonly subject: string;
  /** Kept for every reader: it names nothing from another scope. */
  readonly summary: string;
  readonly detail: Detail;
  /** Other units the condition is about. The summary only counts them: `byIds` names those a reader sees. */
  readonly related?: ReadonlyArray<Ids.UnitId>;
  readonly at: number;
}

/** What one alert keeps, however much it was given: retention bounds how many there are. */
const SUMMARY_MAX = 512;
const DETAIL_KEYS = 16;
const DETAIL_TEXT_MAX = 256;

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

const bounded = (detail: Detail): Detail =>
  Object.fromEntries(
    Object.entries(detail)
      .slice(0, DETAIL_KEYS)
      .map(([key, value]) => [
        clip(key, 64),
        typeof value === "string" ? clip(value, DETAIL_TEXT_MAX) : value,
      ]),
  );

const encodeRelated = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Ids.UnitId)));

const LIST = new Intl.ListFormat("en", { type: "conjunction" });

/**
 * What a `dependency_ready_timeout` says: `unit` started without `late` others, of which `named` are
 * the names its reader may know.
 */
export const waitedOutSummary = (unit: string, late: number, named: ReadonlyArray<string> = []) => {
  const hidden = late - named.length;
  const noun = hidden === 1 ? "server" : "servers";
  const rest =
    named.length === 0
      ? `${hidden === 1 ? "a" : hidden} ${noun} it starts after`
      : `${hidden} other ${noun}`;
  const without = LIST.format(hidden > 0 ? [...named, rest] : named);
  return `${unit} started without ${without}: ${late === 1 ? "it was" : "they were"} not ready in time.`;
};

const ChangedRow = Schema.Struct({
  id: Ids.AlertId,
  kind: Alerts.AlertKind,
  scope: Schema.String,
  state: Schema.Literals(["open", "acknowledged", "resolved"]),
});

/** Changes the alerts `where` picks. Answers the events to publish. */
const update = Effect.fnUntraced(function* (
  set: Statement.Fragment,
  where: Statement.Fragment,
  at: number,
) {
  const sql = yield* WriteSql;
  const rows = yield* sql`
    UPDATE alert SET ${set} WHERE ${where}
    RETURNING id, kind, scope, CASE WHEN resolved_at IS NOT NULL THEN 'resolved'
      WHEN acknowledged_at IS NOT NULL THEN 'acknowledged' ELSE 'open' END AS state
  `.pipe(Rows.all(ChangedRow));
  return Arr.map(rows, (row) => changed({ ...row, at }));
});

const end = Effect.fnUntraced(function* (where: Statement.Fragment, at: number) {
  const sql = yield* WriteSql;
  return yield* update(sql`resolved_at = ${at}`, sql`resolved_at IS NULL AND ${where}`, at);
});

/** Raises the alert, or brings the open one for the same kind and subject up to date. */
export const raise = Effect.fn("Alerts.raise")(function* (alert: Raised) {
  const sql = yield* WriteSql;
  const { kind, severity, scope, subject, at } = alert;
  const detail = yield* Effect.orDie(encodeDetail(bounded(alert.detail)));
  const related = yield* Effect.orDie(encodeRelated(alert.related ?? []));
  const summary = clip(alert.summary, SUMMARY_MAX);
  const [again] = yield* update(
    sql`severity = ${severity}, summary = ${summary}, detail_json = ${detail},
      related_json = ${related}, last_raised_at = ${at}, occurrences = occurrences + 1`,
    sql`kind = ${kind} AND subject = ${subject} AND resolved_at IS NULL`,
    at,
  );
  if (again !== undefined) return again;
  const id = yield* Ids.make("alr");
  yield* sql`
    INSERT INTO alert
      (id, kind, severity, scope, subject, summary, detail_json, related_json, raised_at,
        last_raised_at)
    VALUES (${id}, ${kind}, ${severity}, ${scope}, ${subject}, ${summary}, ${detail}, ${related},
      ${at}, ${at})
  `;
  return changed({ id, kind, scope, state: "open", at });
});

/** Resolves the open alert for `kind` and `subject`, if there is one. */
export const resolve = Effect.fn("Alerts.resolve")(function* (
  kind: Alerts.AlertKind,
  subject: string,
  at: number,
) {
  const sql = yield* WriteSql;
  return yield* end(sql`kind = ${kind} AND subject = ${subject}`, at);
});

/**
 * Resolves the waits that are over. `dependency_ready_timeout` ends once the unit is gone or not
 * wanted running, or each late unit is ready or no longer one it waits for, as the reconciler
 * counts them. `ready_timeout` ends once the unit is ready, halted, not wanted running or gone.
 */
export const settleWaits = Effect.fn("Alerts.settleWaits")(function* (at: number) {
  const sql = yield* WriteSql;
  const isReady = (unit: string) => sql`EXISTS (
    SELECT 1 FROM run r
    WHERE r.unit_id = ${sql(unit)}.id AND r.exited_at IS NULL AND r.ready_at IS NOT NULL
  )`;
  return yield* end(
    sql`(kind = 'dependency_ready_timeout' AND NOT EXISTS (
      SELECT 1 FROM unit u
      JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
      JOIN json_each(alert.related_json) late
      JOIN unit_dependency d ON d.unit_id = u.id AND d.starts_after_unit_id = late.value
      JOIN unit a ON a.id = d.starts_after_unit_id AND a.deleted_at IS NULL
      JOIN project ap ON ap.id = a.project_id AND ap.deleted_at IS NULL
      WHERE alert.subject = 'unit:' || u.id AND u.deleted_at IS NULL
        AND u.wanted_state = 'running'
        AND NOT (coalesce(a.observed_state, 'new') = 'running' AND ${isReady("a")})
        AND (ap.organisation_id = p.organisation_id OR EXISTS (
          SELECT 1 FROM share s
          WHERE s.revoked_at IS NULL AND s.receiving_organisation_id = p.organisation_id
            AND s.scope = 'unit:' || a.id
        ))
    )) OR (kind = 'ready_timeout' AND NOT EXISTS (
      SELECT 1 FROM unit u
      WHERE alert.subject = 'unit:' || u.id AND u.deleted_at IS NULL
        AND u.wanted_state = 'running' AND coalesce(u.observed_state, 'new') <> 'halted'
        AND NOT ${isReady("u")}
    ))`,
    at,
  );
});

const AlertRow = Schema.Struct({
  ...Alerts.Alert.fields,
  detail: Schema.fromJsonString(Alerts.Alert.fields.detail),
  related: Schema.fromJsonString(Schema.Array(Ids.UnitId)),
  raisedAt: Schema.DateTimeUtcFromMillis,
  lastRaisedAt: Schema.DateTimeUtcFromMillis,
  acknowledgedAt: Schema.NullOr(Schema.DateTimeUtcFromMillis),
  resolvedAt: Schema.NullOr(Schema.DateTimeUtcFromMillis),
});

const NameRow = Schema.Struct({ id: Ids.UnitId, name: Schema.String });

/** The alerts with these ids, newest first, naming the related units their reader `sees`. */
export const byIds = Effect.fn("Alerts.byIds")(function* <E, R>(
  ids: ReadonlyArray<Ids.AlertId>,
  sees: (unit: Ids.UnitId) => Effect.Effect<boolean, E, R>,
) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT id, kind, severity, scope, subject, summary, detail_json AS detail,
      related_json AS related, occurrences, raised_at AS raisedAt, last_raised_at AS lastRaisedAt,
      acknowledged_at AS acknowledgedAt, acknowledged_by AS acknowledgedBy,
      resolved_at AS resolvedAt
    FROM alert WHERE ${sql.in("id", ids)} ORDER BY raised_at DESC, id DESC
  `.pipe(Rows.all(AlertRow));
  const related = Arr.dedupe(Arr.flatMap(rows, (row) => row.related));
  const units = yield* sql`
    SELECT id, name FROM unit WHERE ${sql.in("id", related)} AND deleted_at IS NULL ORDER BY name
  `.pipe(Rows.all(NameRow));
  const seen = yield* Effect.filter(units, ({ id }) => sees(id));
  return Arr.map(rows, ({ related: late, ...alert }): Alerts.Alert => {
    const { unit } = alert.detail;
    if (alert.kind !== "dependency_ready_timeout" || late.length === 0) return alert;
    if (typeof unit !== "string") return alert;
    const named = Arr.filter(seen, ({ id }) => late.includes(id));
    const names = Arr.map(named, ({ name }) => name);
    return { ...alert, summary: waitedOutSummary(unit, late.length, names) };
  });
});

/** Marks the alert seen by `actor`. One that already is stays as it was. */
export const acknowledge = Effect.fn("Alerts.acknowledge")(function* (
  id: Ids.AlertId,
  actor: Access.Actor,
  now: number,
) {
  const sql = yield* WriteSql;
  return yield* update(
    sql`acknowledged_at = ${now}, acknowledged_by = ${actor}`,
    sql`id = ${id} AND acknowledged_at IS NULL`,
    now,
  );
});

/** Resolves this one alert by hand. The condition raises a new one if it happens again. */
export const resolveById = Effect.fn("Alerts.resolveById")(function* (
  id: Ids.AlertId,
  now: number,
) {
  const sql = yield* WriteSql;
  return yield* end(sql`id = ${id}`, now);
});
