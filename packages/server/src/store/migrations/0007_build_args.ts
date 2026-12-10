import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

const statements: ReadonlyArray<string> = [
  // What a build was built with: a plain `--build-arg` value, or a BuildKit secret sealed in
  // `secret_version`. Kept with the build so a rebuild can start from them.
  `CREATE TABLE build_arg (
    build_id TEXT NOT NULL REFERENCES build (id) ON DELETE CASCADE,
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 128
      AND name NOT GLOB '*[^A-Za-z0-9_]*' AND name NOT GLOB '[0-9]*'),
    value TEXT,
    secret_version_id TEXT REFERENCES secret_version (id),
    CHECK ((value IS NULL) <> (secret_version_id IS NULL)),
    PRIMARY KEY (build_id, name)
  ) STRICT, WITHOUT ROWID`,

  // A sealed build argument stays for as long as its build does.
  `DROP VIEW active_secret_ref`,
  `CREATE VIEW active_secret_ref (id) AS
   SELECT id FROM (
     SELECT secret_version_id AS id FROM variable
     UNION ALL
     SELECT credential_secret_version_id FROM integration
     UNION ALL
     SELECT docker_hub_secret_version_id FROM installation
     UNION ALL
     SELECT secret_version_id FROM build_arg
     UNION ALL
     SELECT ref.value FROM operation, json_tree(operation.input_json) AS ref
     WHERE ref.type = 'text' AND operation.finished_at IS NULL
     UNION ALL
     SELECT ref.value FROM operation_step AS step
       JOIN operation ON operation.id = step.operation_id,
       json_tree(step.checkpoint_json) AS ref
     WHERE ref.type = 'text' AND operation.finished_at IS NULL
     UNION ALL
     SELECT ref.value FROM effective_spec
       JOIN unit ON unit.deleted_at IS NULL
         AND effective_spec.id IN (unit.desired_spec_id, unit.applied_spec_id),
       json_tree(effective_spec.spec_json) AS ref
     WHERE ref.type = 'text'
   )
   WHERE id GLOB 'scv_*'`,
];

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), {
    concurrency: 1,
    discard: true,
  });
});
