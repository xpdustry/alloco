import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/** The projects and servers an invite joins beside its `scope`, as a JSON array of scopes. */
export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE invite ADD COLUMN additional_scopes_json TEXT NOT NULL DEFAULT '[]'
      CHECK (json_valid(additional_scopes_json))
  `;
});
