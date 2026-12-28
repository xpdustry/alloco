import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE operation ADD COLUMN resolution TEXT CHECK (
    resolution IS NULL OR (state = 'running' AND resolution = 'abandoning')
    OR (state IN ('running', 'needs_attention') AND resolution IN ('failed', 'cancelled'))
  )`;
  yield* sql`UPDATE operation SET resolution = (
    SELECT state FROM operation_step
    WHERE operation_id = operation.id AND state IN ('failed', 'cancelled')
    ORDER BY state = 'failed' DESC LIMIT 1
  ) WHERE finished_at IS NULL`;
  yield* sql`UPDATE operation SET state = 'running', resolution = 'abandoning', abandon_requested_at = NULL
    WHERE abandon_requested_at IS NOT NULL AND resolution IS NULL`;
  yield* sql`ALTER TABLE operation DROP COLUMN abandon_requested_at`;

  yield* sql`CREATE TABLE operation_transition (
    seq INTEGER PRIMARY KEY,
    operation_id TEXT NOT NULL REFERENCES operation (id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    event TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('running', 'attention', 'abandoning', 'ending', 'blocked', 'done', 'failed', 'cancelled'))
  ) STRICT`;
  yield* sql`CREATE INDEX operation_transition_sequence ON operation_transition (operation_id, seq)`;
  const now = yield* Clock.currentTimeMillis;
  yield* sql`INSERT INTO operation_transition (operation_id, at, event, phase)
    SELECT id, ${now}, 'Migrated', CASE
      WHEN resolution = 'abandoning' THEN 'abandoning'
      WHEN state = 'needs_attention' THEN CASE WHEN resolution IS NULL THEN 'attention' ELSE 'blocked' END
      WHEN resolution IS NOT NULL THEN 'ending'
      ELSE state
    END FROM operation`;
});
