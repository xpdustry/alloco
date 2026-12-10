import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

const statements: ReadonlyArray<string> = [
  // When the run passed its readiness check; NULL until then.
  `ALTER TABLE run ADD COLUMN ready_at INTEGER`,
  // The readiness check's last answer: {"at", "ok", "detail"}.
  `ALTER TABLE run ADD COLUMN ready_probe_json TEXT CHECK (ready_probe_json IS NULL OR json_valid(ready_probe_json))`,
  // When an unready run's wait for it runs out, fixed as its start got its turn; NULL for a run
  // ready as it opened.
  `ALTER TABLE run ADD COLUMN ready_by INTEGER`,
  // Every run so far counted as ready as soon as its container ran.
  `UPDATE run SET ready_at = started_at`,

  `ALTER TABLE installation ADD COLUMN start_settings_revision INTEGER NOT NULL DEFAULT 1 CHECK (start_settings_revision >= 1)`,

  `CREATE TABLE alert (
    id TEXT PRIMARY KEY CHECK (id GLOB 'alr_*'),
    kind TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('warning', 'critical')),
    scope TEXT NOT NULL CHECK (
      scope = 'node' OR scope GLOB 'org:org_*' OR scope GLOB 'project:prj_*'
        OR scope GLOB 'unit:unt_*'
    ),
    -- What the condition is about: with kind, what one open alert stands for.
    subject TEXT NOT NULL,
    summary TEXT NOT NULL,
    detail_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json)),
    -- Other units the condition is about, by id: each reader is shown the names of those they may
    -- see as they read it, so no name from another scope is ever stored.
    related_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(related_json)),
    occurrences INTEGER NOT NULL DEFAULT 1 CHECK (occurrences >= 1),
    raised_at INTEGER NOT NULL,
    last_raised_at INTEGER NOT NULL,
    acknowledged_at INTEGER,
    acknowledged_by TEXT,
    resolved_at INTEGER
  ) STRICT`,
  `CREATE UNIQUE INDEX alert_open ON alert (kind, subject) WHERE resolved_at IS NULL`,
  `CREATE INDEX alert_scope ON alert (scope, raised_at, id)`,
  `CREATE INDEX alert_resolved ON alert (resolved_at) WHERE resolved_at IS NOT NULL`,
  // Whatever an alert is about or filed under ends it as it is deleted, by whichever path: a
  // project goes only once its units and volumes have, and an organisation once its projects have.
  ...(
    [
      ["unit", "scope = 'unit:' || NEW.id OR subject = 'unit:' || NEW.id"],
      ["volume", "subject = 'volume:' || NEW.id"],
      ["project", "scope = 'project:' || NEW.id"],
      ["organisation", "scope = 'org:' || NEW.id"],
    ] as const
  ).map(
    ([
      table,
      about,
    ]) => `CREATE TRIGGER ${table}_retire_alerts AFTER UPDATE OF deleted_at ON ${table}
     WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
     BEGIN
       UPDATE alert SET resolved_at = NEW.deleted_at WHERE resolved_at IS NULL AND (${about});
     END`,
  ),
  // A unit that started without a unit shared from another organisation stops waiting for it as
  // the share is revoked, by whichever path: its `dependency_ready_timeout` alert ends if no
  // other late unit still holds it back (the same test as the reconciler's, which cannot see a
  // revocation made elsewhere).
  `CREATE TRIGGER share_settle_waits AFTER UPDATE OF revoked_at ON share
   WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
   BEGIN
     UPDATE alert SET resolved_at = NEW.revoked_at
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
     );
   END`,
];

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), {
    concurrency: 1,
    discard: true,
  });
});
