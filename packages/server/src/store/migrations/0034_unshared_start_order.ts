import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

import * as Rows from "../Rows.ts";

/**
 * Takes off each server's start order a server of another organisation that no live share gives
 * its organisation, as a start order is admitted. Revoking a share left such links behind until
 * revoking took them off: the receiver kept seeing the other organisation's server, and its owner
 * could not delete it. Each server that lost one has its revision moved, as revoking does, so an
 * edit made over the old start order is stale.
 */
export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const unlinked = yield* sql`
    DELETE FROM unit_dependency
    WHERE rowid IN (
      SELECT d.rowid FROM unit_dependency d
      JOIN unit u ON u.id = d.unit_id JOIN project p ON p.id = u.project_id
      JOIN unit t ON t.id = d.starts_after_unit_id JOIN project tp ON tp.id = t.project_id
      WHERE tp.organisation_id <> p.organisation_id
        AND NOT EXISTS (
          SELECT 1 FROM share s
          WHERE s.revoked_at IS NULL AND s.receiving_organisation_id = p.organisation_id
            AND s.scope = 'unit:' || t.id
        )
    )
    RETURNING unit_id AS id
  `.pipe(Rows.ids);
  const units = [...new Set(unlinked.map((row) => row.id))];
  if (units.length === 0) return;
  yield* sql`
    UPDATE unit SET revision = revision + 1, updated_at = ${now} WHERE ${sql.in("id", units)}
  `;
});
