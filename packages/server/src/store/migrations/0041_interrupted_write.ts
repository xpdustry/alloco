import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe("ALTER TABLE volume ADD COLUMN interrupted_write TEXT");
  // An unfinished restore still owns its pin, even if a run looks newer after a clock change.
  yield* sql`
    UPDATE volume AS v SET interrupted_write = json_object('operation',o.id), revision = v.revision + 1
    FROM operation o JOIN operation_step s ON s.operation_id = o.id
    WHERE v.deleted_at IS NULL AND o.volume_id = v.id AND o.kind = 'volume.restore'
      AND o.finished_at IS NULL AND s.tag = 'lifecycle.backup.store'
      AND s.checkpoint_json ->> '$.input.backupId' = v.restore_safety_id
  `;
  // Abandon used to leave the pin even when someone repaired the files and started a server.
  yield* sql`
    UPDATE volume AS v SET interrupted_write = json_object('operation',NULL), revision = v.revision + 1
    FROM backup b
    WHERE b.id = v.restore_safety_id AND v.deleted_at IS NULL AND v.interrupted_write IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM mount m JOIN unit u ON u.id = m.unit_id
        WHERE m.volume_id = v.id AND m.read_only = 0 AND u.deleted_at IS NULL AND (
          (u.wanted_state = 'running' AND u.observed_state = 'running' AND NOT EXISTS (SELECT 1 FROM run WHERE unit_id = u.id))
          OR EXISTS (
            SELECT 1 FROM run r WHERE r.unit_id = u.id AND r.started_at > b.created_at
              AND (r.ready_at IS NOT NULL OR coalesce(r.exited_at, unixepoch() * 1000) - r.started_at > 600000)
          )
        )
      )
  `;
  yield* sql`
    UPDATE backup SET kind = 'manual'
    WHERE id IN (SELECT restore_safety_id FROM volume WHERE interrupted_write IS NULL)
  `;
  yield* sql`UPDATE volume SET restore_safety_id = NULL WHERE interrupted_write IS NULL AND restore_safety_id IS NOT NULL`;
});
