import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/** Whose eyes a session sees the node through, read-only, and until when; both null while its own. */
export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE session ADD COLUMN viewing_person_id TEXT REFERENCES person (id)`;
  yield* sql`
    ALTER TABLE session ADD COLUMN viewing_until INTEGER
      CHECK ((viewing_until IS NULL) = (viewing_person_id IS NULL))
  `;
});
