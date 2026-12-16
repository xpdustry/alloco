import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/**
 * Entries written in the same millisecond keep the order they were written in by `seq`, not by
 * their IDs, which will not sort by creation. Existing entries keep the order their IDs gave them.
 */
export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE history_entry_new (
      seq INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE CHECK (id GLOB 'aud_*'),
      at INTEGER NOT NULL,
      organisation_id TEXT,
      project_id TEXT,
      unit_id TEXT,
      actor TEXT NOT NULL,
      verb TEXT NOT NULL,
      targets_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(targets_json)),
      detail_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json)),
      operation_id TEXT,
      -- The deepest place the entry is filed under, the node for none.
      place TEXT GENERATED ALWAYS AS (CASE
        WHEN unit_id IS NOT NULL THEN 'unit:' || unit_id
        WHEN project_id IS NOT NULL THEN 'project:' || project_id
        WHEN organisation_id IS NOT NULL THEN 'org:' || organisation_id
        ELSE 'node' END) VIRTUAL
    ) STRICT
  `;
  yield* sql`
    INSERT INTO history_entry_new
      (seq, id, at, organisation_id, project_id, unit_id, actor, verb, targets_json, detail_json,
        operation_id)
    SELECT row_number() OVER (ORDER BY at, id), id, at, organisation_id, project_id, unit_id,
      actor, verb, targets_json, detail_json, operation_id
    FROM history_entry
  `;
  yield* sql`DROP TABLE history_entry`;
  yield* sql`ALTER TABLE history_entry_new RENAME TO history_entry`;
  yield* sql`CREATE INDEX history_entry_place ON history_entry (place, at, seq)`;
  yield* sql`CREATE INDEX history_entry_at ON history_entry (at)`;
  yield* sql`
    CREATE TRIGGER history_entry_immutable BEFORE UPDATE ON history_entry
    BEGIN SELECT RAISE (ABORT, 'history_entry rows are immutable'); END
  `;
});
