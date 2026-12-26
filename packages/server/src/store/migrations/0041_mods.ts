import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`
    ALTER TABLE unit ADD COLUMN mods_json TEXT CHECK (mods_json IS NULL OR json_valid(mods_json))
  `);
  yield* sql.unsafe(`
    CREATE TABLE mod_source (
      volume_id TEXT NOT NULL REFERENCES volume (id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
      repo TEXT NOT NULL,
      release TEXT NOT NULL,
      listed_version TEXT,
      PRIMARY KEY (volume_id, path)
    ) STRICT
  `);
  yield* sql.unsafe(`
    CREATE TRIGGER volume_retire_mod_sources AFTER UPDATE OF deleted_at ON volume
    WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
    BEGIN
      DELETE FROM mod_source WHERE volume_id = NEW.id;
    END
  `);
});
