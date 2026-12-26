import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`
    ALTER TABLE volume ADD COLUMN backups_elsewhere INTEGER NOT NULL DEFAULT 0
      CHECK (backups_elsewhere = 0 OR (backups_elsewhere = 1 AND backups_not_needed = 1))
  `);
});
