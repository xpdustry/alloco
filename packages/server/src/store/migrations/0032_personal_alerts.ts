import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Rows from "../Rows.ts";

/**
 * An alert may be filed on a person's own account, for what is theirs alone: their API tokens,
 * which warn before they expire and once they have, each once per expiry.
 *
 * SQLite cannot change a CHECK in place, so `alert` is rebuilt with every row it held. Dropping it
 * would delete what Discord last showed of each alert with it, and the triggers that end alerts
 * name it: those are put aside and put back as they were.
 */
const ALERT = `CREATE TABLE alert_next (
    id TEXT PRIMARY KEY CHECK (id GLOB 'alr_*'),
    kind TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('warning', 'critical')),
    scope TEXT NOT NULL CHECK (
      scope = 'node' OR scope GLOB 'org:org_*' OR scope GLOB 'project:prj_*'
        OR scope GLOB 'unit:unt_*' OR scope GLOB 'person:per_*'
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
  ) STRICT`;

const COLUMNS = `id, kind, severity, scope, subject, summary, detail_json, related_json, occurrences,
  raised_at, last_raised_at, acknowledged_at, acknowledged_by, resolved_at`;

const INDEXES: ReadonlyArray<string> = [
  `CREATE UNIQUE INDEX alert_open ON alert (kind, subject) WHERE resolved_at IS NULL`,
  `CREATE INDEX alert_scope ON alert (scope, raised_at, id)`,
  `CREATE INDEX alert_resolved ON alert (resolved_at) WHERE resolved_at IS NOT NULL`,
];

/**
 * A revoked token warns of nothing, by whichever path it was revoked: by its owner, as it signs
 * out, with the token that minted it, as its owner is disabled, or in a recovery.
 */
const TOKEN_RETIRES = `CREATE TRIGGER token_retire_alerts AFTER UPDATE OF revoked_at ON token
   WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
   BEGIN
     UPDATE alert SET resolved_at = NEW.revoked_at
     WHERE resolved_at IS NULL AND subject = 'token:' || NEW.id;
   END`;

const SchemaRow = Schema.Struct({ name: Schema.String, sql: Schema.String });

/**
 * The expiry its owner was last warned of, and told had passed: each alert is raised once per
 * expiry, which the token keeps since retention trims resolved alerts.
 */
const TOKEN_TOLD: ReadonlyArray<string> = [
  `ALTER TABLE token ADD COLUMN expiry_warned_for INTEGER`,
  `ALTER TABLE token ADD COLUMN expiry_lapsed_for INTEGER`,
];

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const run = (statement: string) => sql.unsafe(statement).pipe(Effect.asVoid);
  for (const statement of TOKEN_TOLD) yield* run(statement);
  const triggers = yield* sql`
    SELECT name, sql FROM sqlite_master
    WHERE type = 'trigger' AND sql LIKE '%alert%' ORDER BY name
  `.pipe(Rows.all(SchemaRow));
  // The table first, then its index: the primary key's own index has no SQL to keep.
  const messages = yield* sql`
    SELECT name, sql FROM sqlite_master
    WHERE tbl_name = 'discord_message' AND sql IS NOT NULL
    ORDER BY type = 'index', name
  `.pipe(Rows.all(SchemaRow));

  for (const trigger of triggers) yield* run(`DROP TRIGGER ${trigger.name}`);
  yield* run(`CREATE TEMP TABLE discord_message_kept AS SELECT * FROM discord_message`);
  yield* run(`DROP TABLE discord_message`);

  yield* run(ALERT);
  yield* run(`INSERT INTO alert_next (${COLUMNS}) SELECT ${COLUMNS} FROM alert`);
  yield* run(`DROP TABLE alert`);
  yield* run(`ALTER TABLE alert_next RENAME TO alert`);
  for (const index of INDEXES) yield* run(index);

  for (const kept of messages) yield* run(kept.sql);
  yield* run(`INSERT INTO discord_message SELECT * FROM temp.discord_message_kept`);
  yield* run(`DROP TABLE temp.discord_message_kept`);
  for (const trigger of triggers) yield* run(trigger.sql);
  yield* run(TOKEN_RETIRES);
});
