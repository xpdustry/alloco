import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe("ALTER TABLE volume ADD COLUMN interrupted_write TEXT");
  yield* sql`
    UPDATE volume SET interrupted_write = json_object('kind','restore','operation',NULL,'source',NULL,'since',NULL),
      revision = revision + 1
    WHERE restore_safety_id IS NOT NULL AND deleted_at IS NULL
  `;
});
