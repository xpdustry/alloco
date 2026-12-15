import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/** Deleted rows keep their codes. A collision must never send an old link to a new resource. */
export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE INDEX organisation_link ON organisation (substr(id, -10))`;
  yield* sql`CREATE INDEX project_link ON project (substr(id, -10))`;
  yield* sql`CREATE INDEX unit_link ON unit (substr(id, -10))`;
});
