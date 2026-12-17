import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

const statements: ReadonlyArray<string> = [
  // What each person pinned: a project, or a file of a server. `seq` keeps the order they did.
  `CREATE TABLE pin (
    seq INTEGER PRIMARY KEY,
    person_id TEXT NOT NULL REFERENCES person (id) ON DELETE CASCADE,
    project_id TEXT REFERENCES project (id) ON DELETE CASCADE,
    unit_id TEXT REFERENCES unit (id) ON DELETE CASCADE,
    path TEXT,
    CHECK ((project_id IS NULL) <> (unit_id IS NULL)),
    CHECK ((unit_id IS NULL) = (path IS NULL))
  ) STRICT`,
  `CREATE UNIQUE INDEX pin_project ON pin (person_id, project_id) WHERE project_id IS NOT NULL`,
  `CREATE UNIQUE INDEX pin_file ON pin (person_id, unit_id, path) WHERE unit_id IS NOT NULL`,
];

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), {
    concurrency: 1,
    discard: true,
  });
});
