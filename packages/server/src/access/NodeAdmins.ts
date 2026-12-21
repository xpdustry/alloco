import { Permissions } from "@alloco/contract/pure";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

import { Conflict } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

/** Everything of the node itself, and every say over who holds what. */
const ADMIN: ReadonlyArray<Permissions.PermissionId> = [
  ...Permissions.NODE_ONLY,
  "members.read",
  "members.manage",
  "roles.manage",
  "shares.manage",
];

/**
 * Active people holding, on the node, a role with all of `ADMIN`: those who can still hand anyone
 * anything. With none left, nobody could ever grant a node role again. Each permission counts
 * once: the app stores a role's list without repeats, but one edited by hand could make up the
 * count with a repeat and pass for an admin.
 */
const count = SqlClient.SqlClient.use(
  (sql) => sql`
    SELECT count(*) AS count FROM person p
    JOIN membership m ON m.person_id = p.id AND m.scope = 'node'
    JOIN role r ON r.id = m.role_id AND r.deleted_at IS NULL
    WHERE p.disabled_at IS NULL AND p.deactivated_at IS NULL
      AND (SELECT count(DISTINCT value) FROM json_each(r.permissions_json)
        WHERE ${sql.in("value", ADMIN)})
        = ${ADMIN.length}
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
        "This would leave the node with no admin. Give another person Node Admin, or a role with every permission of the node and of access, on the node first.",
    });
  }
  return result;
});
