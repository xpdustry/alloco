import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/**
 * Builds are paged newest first with the ID breaking ties, read off these indexes alone; those a
 * server can run have their own, so a page of them never walks past failed ones.
 */
export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP INDEX build_project`;
  yield* sql`CREATE INDEX build_project ON build (project_id, created_at, id)`;
  yield* sql`
    CREATE INDEX build_deployable ON build (project_id, created_at, id)
    WHERE outcome = 'succeeded' AND image_removed_at IS NULL
  `;
});
