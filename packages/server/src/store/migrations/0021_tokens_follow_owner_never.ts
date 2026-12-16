import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/**
 * A token that follows its owner may now never expire, like one with grants: its owner is warned
 * and can revoke it. Migration 18 tied the column to an expiry, so it is carried over to one
 * without that check, keeping every row's value.
 */
const statements: ReadonlyArray<string> = [
  `ALTER TABLE token ADD COLUMN follows_owner_next INTEGER NOT NULL DEFAULT 0
     CHECK (follows_owner_next IN (0, 1))`,
  `UPDATE token SET follows_owner_next = follows_owner`,
  `ALTER TABLE token DROP COLUMN follows_owner`,
  `ALTER TABLE token RENAME COLUMN follows_owner_next TO follows_owner`,
];

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), {
    concurrency: 1,
    discard: true,
  });
});
