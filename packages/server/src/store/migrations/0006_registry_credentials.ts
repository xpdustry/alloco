import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

const statements: ReadonlyArray<string> = [
  // The account a `registry` integration signs in with: every one holds one, no other kind does.
  `ALTER TABLE integration ADD COLUMN username TEXT
   CHECK ((kind = 'registry') = (username IS NOT NULL))`,
  // An organisation holds one set of credentials per registry, so a pull never has to choose.
  `CREATE UNIQUE INDEX integration_registry ON integration (organisation_id, address)
   WHERE kind = 'registry'`,

  // The node's own Docker Hub account, for pulls no organisation's integration covers.
  `ALTER TABLE installation ADD COLUMN docker_hub_secret_version_id TEXT
   REFERENCES secret_version (id)`,
  `ALTER TABLE installation ADD COLUMN docker_hub_username TEXT
   CHECK ((docker_hub_username IS NULL) = (docker_hub_secret_version_id IS NULL))`,
  `ALTER TABLE installation ADD COLUMN docker_hub_revision INTEGER NOT NULL DEFAULT 1
   CHECK (docker_hub_revision >= 1)`,

  `DROP VIEW active_secret_ref`,
  `CREATE VIEW active_secret_ref (id) AS
   SELECT id FROM (
     SELECT secret_version_id AS id FROM variable
     UNION ALL
     SELECT credential_secret_version_id FROM integration
     UNION ALL
     SELECT docker_hub_secret_version_id FROM installation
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
