/**
 * The alert rows: one open alert per `(kind, subject)`, raised and resolved inside the caller's
 * transaction, which publishes the returned events on commit.
 */
import { Access, Alerts, Ids } from "@alloco/contract";
import { alertChanged as changed } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

type Detail = Readonly<Record<string, string | number | boolean | null>>;

const encodeDetail = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Record(
      Schema.String,
      Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]),
    ),
  ),
);

export interface Raised {
  readonly kind: Alerts.AlertKind;
  readonly severity: Alerts.AlertSeverity;
  readonly scope: Alerts.AlertScope;
  /** What the condition is about (`unit:…`, `volume:…`, `domain:…`, `token:…`): one open alert per kind and subject. */
  readonly subject: string;
  /** Kept for every reader: it names nothing from another scope. */
  readonly summary: string;
  readonly detail: Detail;
  /** Other units the condition is about: shown by name only to a reader who may see each. */
  readonly related?: ReadonlyArray<Ids.UnitId>;
  readonly at: number;
}

/** What one alert keeps, however much it was given: retention bounds how many there are. */
const SUMMARY_MAX = 512;
const DETAIL_KEYS = 16;
const DETAIL_TEXT_MAX = 256;

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

const boundedDetail = (detail: Detail): Detail =>
  Object.fromEntries(
    Arr.map(Arr.take(Object.entries(detail), DETAIL_KEYS), ([key, value]) => [
      clip(key, 64),
      typeof value === "string" ? clip(value, DETAIL_TEXT_MAX) : value,
    ]),
  );

const encodeRelated = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Ids.UnitId)));

const LIST = new Intl.ListFormat("en", { type: "conjunction" });

/**
 * What a `dependency_ready_timeout` alert says: `unit` started without `late` units it starts
 * after, naming those in `named` and counting the rest.
 */
export const waitedOutSummary = (unit: string, named: ReadonlyArray<string>, late: number) => {
  const hidden = late - named.length;
  const noun = hidden === 1 ? "unit" : "units";
  const rest =
    hidden <= 0
      ? []
      : [named.length === 0 ? `${hidden} ${noun} it starts after` : `${hidden} other ${noun}`];
  return `${unit} started without ${LIST.format([...named, ...rest])}: ${late === 1 ? "it was" : "they were"} not ready in time.`;
};

const ChangedRow = Schema.Struct({
  id: Ids.AlertId,
  scope: Schema.String,
  acknowledged_at: Schema.NullOr(Schema.Int),
});

const EndedRow = Schema.Struct({
  id: Ids.AlertId,
  kind: Alerts.AlertKind,
  scope: Schema.String,
  resolved_at: Schema.NullOr(Schema.Int),
});

/** Raises the alert, or brings the open one for the same kind and subject up to date. */
export const raise = Effect.fn("Alerts.raise")(function* (alert: Raised) {
  const sql = yield* WriteSql;
  const detail = yield* Effect.orDie(encodeDetail(boundedDetail(alert.detail)));
  const related = yield* Effect.orDie(encodeRelated(alert.related ?? []));
  const summary = clip(alert.summary, SUMMARY_MAX);
  const again = yield* sql`
    UPDATE alert SET severity = ${alert.severity}, summary = ${summary},
      detail_json = ${detail}, related_json = ${related}, last_raised_at = ${alert.at},
      occurrences = occurrences + 1
    WHERE kind = ${alert.kind} AND subject = ${alert.subject} AND resolved_at IS NULL
    RETURNING id, scope, acknowledged_at
  `.pipe(Rows.oneOption(ChangedRow));
  if (Option.isSome(again)) {
    const state = again.value.acknowledged_at === null ? "open" : "acknowledged";
    return changed({ ...again.value, kind: alert.kind, state, at: alert.at });
  }
  const id = yield* Ids.make("alr");
  yield* sql`
    INSERT INTO alert
      (id, kind, severity, scope, subject, summary, detail_json, related_json, raised_at,
        last_raised_at)
    VALUES (${id}, ${alert.kind}, ${alert.severity}, ${alert.scope}, ${alert.subject},
      ${summary}, ${detail}, ${related}, ${alert.at}, ${alert.at})
  `;
  return changed({ id, kind: alert.kind, scope: alert.scope, state: "open", at: alert.at });
});

/** Resolves the open alert for `kind` and `subject`, if there is one. */
export const resolve = Effect.fn("Alerts.resolve")(function* (
  kind: Alerts.AlertKind,
  subject: string,
  at: number,
) {
  const sql = yield* WriteSql;
  const ended = yield* sql`
    UPDATE alert SET resolved_at = ${at}
    WHERE kind = ${kind} AND subject = ${subject} AND resolved_at IS NULL
    RETURNING id, scope, acknowledged_at
  `.pipe(Rows.all(ChangedRow));
  return ended.map((row) => changed({ ...row, kind, state: "resolved", at }));
});

/**
 * Resolves each open `dependency_ready_timeout` alert whose late units no longer hold its unit
 * back: the unit is gone or not wanted running, or each of them is ready or no longer one it
 * waits for (not a dependency, deleted, or another organisation's no longer shared with it, as
 * the reconciler counts them). Resolves each open `ready_timeout` alert too, once its unit is ready,
 * halted, not wanted running or gone.
 */
export const settleWaits = Effect.fn("Alerts.settleWaits")(function* (at: number) {
  const sql = yield* WriteSql;
  const ended = yield* sql`
    UPDATE alert SET resolved_at = ${at}
    WHERE kind = 'dependency_ready_timeout' AND resolved_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM unit u
      JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
      JOIN json_each(alert.related_json) late
      JOIN unit_dependency d ON d.unit_id = u.id AND d.starts_after_unit_id = late.value
      JOIN unit a ON a.id = d.starts_after_unit_id AND a.deleted_at IS NULL
      JOIN project ap ON ap.id = a.project_id AND ap.deleted_at IS NULL
      WHERE alert.subject = 'unit:' || u.id AND u.deleted_at IS NULL
        AND u.wanted_state = 'running'
        AND NOT (
          coalesce(a.observed_state, 'new') = 'running' AND EXISTS (
            SELECT 1 FROM run r
            WHERE r.unit_id = a.id AND r.exited_at IS NULL AND r.ready_at IS NOT NULL
          )
        )
        AND (
          ap.organisation_id = p.organisation_id OR EXISTS (
            SELECT 1 FROM share s
            WHERE s.revoked_at IS NULL AND s.receiving_organisation_id = p.organisation_id
              AND s.scope = 'unit:' || a.id
          )
        )
    )
    RETURNING id, scope, acknowledged_at
  `.pipe(Rows.all(ChangedRow));
  const ready = yield* sql`
    UPDATE alert SET resolved_at = ${at}
    WHERE kind = 'ready_timeout' AND resolved_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM unit u
      WHERE alert.subject = 'unit:' || u.id AND u.deleted_at IS NULL
        AND u.wanted_state = 'running' AND coalesce(u.observed_state, 'new') <> 'halted'
        AND NOT EXISTS (
          SELECT 1 FROM run r
          WHERE r.unit_id = u.id AND r.exited_at IS NULL AND r.ready_at IS NOT NULL
        )
    )
    RETURNING id, scope, acknowledged_at
  `.pipe(Rows.all(ChangedRow));
  return [
    ...ended.map((row) =>
      changed({ ...row, kind: "dependency_ready_timeout", state: "resolved", at }),
    ),
    ...ready.map((row) => changed({ ...row, kind: "ready_timeout", state: "resolved", at })),
  ];
});

/** Whether an alert of one of `kinds` is open for `subject`. */
export const isOpen = (kinds: ReadonlyArray<Alerts.AlertKind>, subject: string) =>
  ReadSql.use((sql) =>
    Effect.map(
      sql`
        SELECT 1 FROM alert
        WHERE ${sql.in("kind", kinds)} AND subject = ${subject} AND resolved_at IS NULL LIMIT 1
      `.values,
      (rows) => rows.length > 0,
    ),
  );

const AlertRow = Schema.Struct({
  id: Ids.AlertId,
  kind: Alerts.AlertKind,
  severity: Alerts.AlertSeverity,
  scope: Alerts.AlertScope,
  subject: Schema.String,
  summary: Schema.String,
  detail_json: Schema.fromJsonString(Alerts.Alert.fields.detail),
  related_json: Schema.fromJsonString(Schema.Array(Ids.UnitId)),
  occurrences: Schema.Int,
  raised_at: Schema.Int,
  last_raised_at: Schema.Int,
  acknowledged_at: Schema.NullOr(Schema.Int),
  acknowledged_by: Schema.NullOr(Access.Actor),
  resolved_at: Schema.NullOr(Schema.Int),
});

const at = (millis: number | null) => (millis === null ? null : DateTime.makeUnsafe(millis));

const alertOf = (row: typeof AlertRow.Type): Alerts.Alert => ({
  id: row.id,
  kind: row.kind,
  severity: row.severity,
  scope: row.scope,
  subject: row.subject,
  summary: row.summary,
  detail: row.detail_json,
  occurrences: row.occurrences,
  raisedAt: DateTime.makeUnsafe(row.raised_at),
  lastRaisedAt: DateTime.makeUnsafe(row.last_raised_at),
  acknowledgedAt: at(row.acknowledged_at),
  acknowledgedBy: row.acknowledged_by,
  resolvedAt: at(row.resolved_at),
});

/** Whether the reader may see a unit, as they read an alert. */
export type Sees = (unit: Ids.UnitId) => Effect.Effect<boolean, SqlError.SqlError, ReadSql>;

const NameRow = Schema.Struct({ id: Ids.UnitId, name: Schema.String });

/** The names of the related units the reader sees, by name. A deleted unit has none. */
const namesSeen = Effect.fn("Alerts.namesSeen")(function* (
  related: ReadonlyArray<Ids.UnitId>,
  sees: Sees,
) {
  const sql = yield* ReadSql;
  const live = yield* sql`
    SELECT id, name FROM unit WHERE ${sql.in("id", related)} AND deleted_at IS NULL ORDER BY name
  `.pipe(Rows.all(NameRow));
  const seen = yield* Effect.filter(live, (unit) => sees(unit.id));
  return Arr.map(seen, (unit) => unit.name);
});

/** The alert as its reader may see it: the related units they see are named, the rest counted. */
const shownTo = (sees: Sees) => (row: typeof AlertRow.Type) =>
  Effect.gen(function* () {
    const alert = alertOf(row);
    const unit = alert.detail["unit"];
    const late = row.related_json.length;
    if (row.kind !== "dependency_ready_timeout" || late === 0 || typeof unit !== "string") {
      return alert;
    }
    const named = yield* namesSeen(row.related_json, sees);
    return { ...alert, summary: waitedOutSummary(unit, named, late) };
  });

/** The alerts with these ids, newest first, as a reader who `sees` units may see them. */
export const byIds = (ids: ReadonlyArray<Ids.AlertId>, sees: Sees) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id, kind, severity, scope, subject, summary, detail_json, related_json, occurrences,
        raised_at, last_raised_at, acknowledged_at, acknowledged_by, resolved_at
      FROM alert WHERE ${sql.in("id", ids)} ORDER BY raised_at DESC, id DESC
    `.pipe(
      Rows.all(AlertRow),
      Effect.flatMap((rows) => Effect.forEach(rows, shownTo(sees), { concurrency: 1 })),
    ),
  );

/** Marks the alert seen by `actor`. One that already is stays as it was. */
export const acknowledge = Effect.fn("Alerts.acknowledge")(function* (
  id: Ids.AlertId,
  actor: Access.Actor,
  now: number,
) {
  const sql = yield* WriteSql;
  const marked = yield* sql`
    UPDATE alert SET acknowledged_at = ${now}, acknowledged_by = ${actor}
    WHERE id = ${id} AND acknowledged_at IS NULL
    RETURNING id, kind, scope, resolved_at
  `.pipe(Rows.all(EndedRow));
  return marked.map((row) =>
    changed({ ...row, state: row.resolved_at === null ? "acknowledged" : "resolved", at: now }),
  );
});

/** Resolves this one alert by hand. The condition raises a new one if it happens again. */
export const resolveById = Effect.fn("Alerts.resolveById")(function* (
  id: Ids.AlertId,
  now: number,
) {
  const sql = yield* WriteSql;
  const ended = yield* sql`
    UPDATE alert SET resolved_at = ${now} WHERE id = ${id} AND resolved_at IS NULL
    RETURNING id, kind, scope, resolved_at
  `.pipe(Rows.all(EndedRow));
  return ended.map((row) => changed({ ...row, state: "resolved", at: now }));
});
