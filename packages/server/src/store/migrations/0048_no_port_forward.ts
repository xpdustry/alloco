import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/** Port forwarding is gone, and a stored permission that the catalog does not name fails to read. */
export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE role SET permissions_json = (
      SELECT json_group_array(value ORDER BY key) FROM json_each(role.permissions_json)
      WHERE value <> 'network.forward'
    )
    WHERE EXISTS (SELECT 1 FROM json_each(role.permissions_json) WHERE value = 'network.forward')
  `;
  yield* sql`DELETE FROM token_grant WHERE permission = 'network.forward'`;
});
