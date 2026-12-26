import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe("ALTER TABLE volume ADD COLUMN interrupted_write TEXT");
  // An unfinished restore still owns its pin, even if a run looks newer after a clock change.
  yield* sql`
    UPDATE volume AS v SET interrupted_write = json_object(
        'kind','restore','operation',o.id,'source',o.source_backup_id,'since',NULL
      ), revision = v.revision + 1
    FROM operation o JOIN operation_step s ON s.operation_id = o.id
    WHERE v.deleted_at IS NULL AND o.volume_id = v.id AND o.kind = 'volume.restore'
      AND o.finished_at IS NULL AND s.tag = 'lifecycle.backup.store'
      AND s.checkpoint_json ->> '$.input.backupId' = v.restore_safety_id
  `;
  // Abandon used to leave the pin even when someone repaired the files and started a server.
  yield* sql`
    UPDATE volume AS v SET interrupted_write = json_object(
        'kind','restore','operation',NULL,'source',NULL,'since',NULL
      ), revision = v.revision + 1
    FROM backup b
    WHERE b.id = v.restore_safety_id AND v.deleted_at IS NULL AND v.interrupted_write IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM mount m JOIN unit u ON u.id = m.unit_id
        WHERE m.volume_id = v.id AND u.deleted_at IS NULL AND (
          (u.wanted_state = 'running' AND u.observed_state = 'running')
          OR EXISTS (SELECT 1 FROM run r WHERE r.unit_id = u.id AND r.started_at > b.created_at)
        )
      )
  `;
});
