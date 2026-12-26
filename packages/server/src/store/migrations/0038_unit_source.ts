import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE unit_source (
      unit_id TEXT NOT NULL REFERENCES unit (id),
      -- What the server is on, and the one before it, which an undo goes back to.
      place TEXT NOT NULL CHECK (place IN ('current', 'previous')),
      image_ref TEXT NOT NULL,
      image_digest TEXT NOT NULL,
      -- The build that made the image, and the ref the server follows: NULL for a registry image.
      build_id TEXT REFERENCES build (id),
      ref TEXT,
      -- The deploy that put it there: NULL when the source was changed in another way.
      deploy_id TEXT,
      deployed_at INTEGER NOT NULL,
      CHECK ((build_id IS NULL) = (ref IS NULL)),
      PRIMARY KEY (unit_id, place)
    ) STRICT, WITHOUT ROWID
  `;
  yield* sql`
    INSERT INTO unit_source (unit_id, place, image_ref, image_digest, build_id, ref, deployed_at)
    SELECT u.id, 'current', s.image_ref, s.image_digest, b.id, b.ref, s.created_at
    FROM unit u
    JOIN effective_spec s ON s.id = coalesce(u.desired_spec_id, u.applied_spec_id)
    LEFT JOIN build b ON b.id = substr(s.image_ref, length('alloco.local/build:') + 1)
    WHERE u.deleted_at IS NULL
  `;
  // History rows refuse every update, so its trigger is away while the verb is renamed.
  yield* sql`DROP TRIGGER history_entry_immutable`;
  yield* sql`UPDATE history_entry SET verb = 'unit.deploy' WHERE verb = 'unit.redeploy'`;
  yield* sql`
    CREATE TRIGGER history_entry_immutable BEFORE UPDATE ON history_entry
    BEGIN SELECT RAISE (ABORT, 'history_entry rows are immutable'); END
  `;
});
