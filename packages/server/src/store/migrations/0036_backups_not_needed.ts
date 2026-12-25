import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`
    ALTER TABLE volume ADD COLUMN backups_not_needed INTEGER NOT NULL DEFAULT 0
      CHECK (backups_not_needed = 0 OR (backups_not_needed = 1 AND backup_policy_id IS NULL))
  `);
});
