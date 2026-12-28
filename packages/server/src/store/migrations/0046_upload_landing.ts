import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE upload ADD COLUMN landing INTEGER NOT NULL DEFAULT 0 CHECK (landing IN (0, 1))`;
  yield* sql`UPDATE upload SET landing = 1 WHERE id IN (
    SELECT json_extract(checkpoint_json, '$.input.uploadId') FROM operation_step
    WHERE tag = 'storage.files.upload' AND json_extract(checkpoint_json, '$.state') = 'landing'
  )`;
  yield* sql`UPDATE operation_step SET checkpoint_json = json_remove(checkpoint_json, '$.state')
    WHERE tag = 'storage.files.upload' AND json_extract(checkpoint_json, '$.state') = 'landing'`;
});
