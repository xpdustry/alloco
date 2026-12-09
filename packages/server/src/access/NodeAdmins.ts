import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

import { Conflict } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

/**
 * Active people holding both Node full and Access full on the node: those who can still hand
 * anyone anything. With none left, nobody could ever grant a node role again.
 */
const count = SqlClient.SqlClient.use(
  (sql) => sql`
    SELECT count(*) AS count FROM person p
    JOIN membership m ON m.person_id = p.id AND m.scope = 'node'
    JOIN role r ON r.id = m.role_id AND r.deleted_at IS NULL
    WHERE p.disabled_at IS NULL AND p.deactivated_at IS NULL
      AND r.node_level = 'full' AND r.access_level = 'full'
  `,
).pipe(Rows.count);

/** Runs `change` in the caller's transaction and fails it whole if it took the node's last admin. */
export const kept = Effect.fn("NodeAdmins.kept")(function* <A, E, R>(
  change: Effect.Effect<A, E, R>,
) {
  const before = yield* count;
  const result = yield* change;
  if (before > 0 && (yield* count) === 0) {
    return yield* Conflict.make({
      code: "last_node_admin",
      detail:
        "This would leave the node with no admin. Give another person Node full and Access full on the node first.",
    });
  }
  return result;
});
