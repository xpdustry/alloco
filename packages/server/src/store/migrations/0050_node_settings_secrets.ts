import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/** Every secret version the node settings name stays, CrowdSec's key among them. */
export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP VIEW active_secret_ref`;
  yield* sql`
    CREATE VIEW active_secret_ref (id) AS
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
      SELECT ref.value FROM installation, json_tree(installation.node_settings_json) AS ref
      WHERE ref.type = 'text'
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
    WHERE id GLOB 'scv_*'
  `;
});
