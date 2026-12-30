import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/** How long a new image must run without a crash, else its deploy is undone; `NULL` where none is. */
export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE unit ADD COLUMN rollback_watch_seconds INTEGER CHECK (rollback_watch_seconds >= 0)
  `;
  yield* sql`
    ALTER TABLE unit ADD COLUMN rollback_backups INTEGER NOT NULL DEFAULT 1
      CHECK (rollback_backups IN (0, 1))
  `;
});
