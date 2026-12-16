import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

const statements: ReadonlyArray<string> = [
  // How the node runs, once set in the app: NULL until the first boot imports what launch.json set.
  `ALTER TABLE installation ADD COLUMN node_settings_json TEXT
   CHECK (node_settings_json IS NULL OR json_valid(node_settings_json))`,
  `ALTER TABLE installation ADD COLUMN node_settings_revision INTEGER NOT NULL DEFAULT 1
   CHECK (node_settings_revision >= 1)`,
  // Headers sent with every OTLP export, sealed: they often carry a collector's API key.
  `ALTER TABLE installation ADD COLUMN otlp_headers_secret_version_id TEXT
   REFERENCES secret_version (id)`,
  // The settings that apply on restart as the last boot took them on. A node an update or restart
  // rolled back to boots with these again, not with the saved ones it may have failed on.
  `ALTER TABLE installation ADD COLUMN node_applied_json TEXT
   CHECK (node_applied_json IS NULL OR json_valid(node_applied_json))`,

  `DROP VIEW active_secret_ref`,
  `CREATE VIEW active_secret_ref (id) AS
   SELECT id FROM (
     SELECT secret_version_id AS id FROM variable
     UNION ALL
     SELECT credential_secret_version_id FROM integration
     UNION ALL
     SELECT docker_hub_secret_version_id FROM installation
     UNION ALL
     SELECT otlp_headers_secret_version_id FROM installation
     UNION ALL
     SELECT json_extract(node_applied_json, '$.otlpHeaders') FROM installation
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
