import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/** Forgets the records from before fingerprints were JSON, so those servers ask for a restart. */
export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE unit SET applied_config = NULL WHERE applied_config NOT LIKE '{%'`;
});
