import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/**
 * Until now nothing recorded when a token was used. What each one did is in History and on its
 * operations: the latest of those stands in for its last use. Reads left no trace, so a token that
 * only ever read stays unused until its next request.
 *
 * An operation goes on under the token that asked for it, even once that token is gone. So it
 * counts when it was asked for, not at what it filed later, and nothing counts past a token's end.
 */
export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE token SET last_used_at = used.at
    FROM (
      SELECT t.id, max(did.at) AS at
      FROM (
        -- The shares a deleted server ends are filed when the delete gets there, without its ID.
        SELECT actor, at FROM history_entry
        WHERE actor GLOB 'token:*' AND (operation_id IS NULL OR verb = 'operation.recovered')
          AND json_extract(detail_json, '$.because') IS NOT 'server_deleted'
        UNION ALL
        SELECT actor, min(at) AS at FROM history_entry
        WHERE actor GLOB 'token:*' AND operation_id IS NOT NULL AND verb <> 'operation.recovered'
        GROUP BY operation_id, actor
        UNION ALL
        SELECT actor, created_at AS at FROM operation WHERE actor GLOB 'token:*'
      ) AS did
      JOIN token t ON t.id = substr(did.actor, length('token:') + 1)
      WHERE (t.revoked_at IS NULL OR did.at <= t.revoked_at)
        AND (t.expires_at IS NULL OR did.at <= t.expires_at)
      GROUP BY t.id
    ) AS used
    WHERE used.id = token.id AND token.last_used_at IS NULL
  `;
});
