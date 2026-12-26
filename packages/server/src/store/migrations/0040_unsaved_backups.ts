import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`
    ALTER TABLE backup ADD COLUMN unsaved INTEGER NOT NULL DEFAULT 0 CHECK (unsaved IN (0, 1))
  `);
});
