import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/** The icon and colour picked for a project, for everyone who sees it; null while none was. */
export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE project ADD COLUMN look_json TEXT CHECK (look_json IS NULL OR json_valid(look_json))`;
});
