import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE operation_step
    SET checkpoint_json = json_set(checkpoint_json, '$.state', json_object('phase', 'done'))
    WHERE tag = 'lifecycle.backup.store' AND state IN ('running', 'needs_attention', 'waiting')
      AND EXISTS (
        SELECT 1 FROM backup
        WHERE id = checkpoint_json ->> '$.input.backupId' AND state = 'done'
      )
  `;
});
