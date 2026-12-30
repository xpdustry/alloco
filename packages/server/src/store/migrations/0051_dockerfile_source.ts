import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/**
 * A build comes from a Git repository or from the text of a Dockerfile. SQLite cannot relax a
 * constraint in place, and dropping `build` would cascade to `build_arg`, so its rows wait aside.
 */
const statements = [
  `CREATE TABLE kept_build AS SELECT * FROM build`,
  `CREATE TABLE kept_build_arg AS SELECT * FROM build_arg`,
  `CREATE TABLE kept_unit_source AS SELECT * FROM unit_source`,
  `DELETE FROM build_arg`,
  `DROP TABLE unit_source`,
  `DROP TABLE build`,
  `CREATE TABLE build (
      id TEXT PRIMARY KEY CHECK (id GLOB 'bld_*'),
      project_id TEXT NOT NULL REFERENCES project (id),
      repository TEXT CHECK (repository GLOB 'https://?*' AND length(repository) <= 2048),
      ref TEXT CHECK (length(ref) BETWEEN 1 AND 255),
      context TEXT NOT NULL DEFAULT '.' CHECK (length(context) <= 255 AND context NOT GLOB '/*'
        AND context NOT GLOB '*..*'),
      dockerfile TEXT NOT NULL DEFAULT 'Dockerfile' CHECK (length(dockerfile) BETWEEN 1 AND 255
        AND dockerfile NOT GLOB '/*' AND dockerfile NOT GLOB '*..*'),
      dockerfile_content TEXT CHECK (length(CAST(dockerfile_content AS BLOB)) BETWEEN 1 AND 65536),
      integration_id TEXT REFERENCES integration (id) ON DELETE SET NULL,
      operation_id TEXT NOT NULL UNIQUE CHECK (operation_id GLOB 'op_*'),
      actor TEXT NOT NULL,
      commit_sha TEXT CHECK (commit_sha IS NULL OR (length(commit_sha) IN (40, 64)
        AND commit_sha NOT GLOB '*[^0-9a-f]*')),
      image_id TEXT CHECK (image_id IS NULL OR (image_id GLOB 'sha256:*' AND length(image_id) = 71
        AND substr(image_id, 8) NOT GLOB '*[^0-9a-f]*')),
      manifest_digest TEXT CHECK (manifest_digest IS NULL OR (manifest_digest GLOB 'sha256:*'
        AND length(manifest_digest) = 71 AND substr(manifest_digest, 8) NOT GLOB '*[^0-9a-f]*')),
      image_bytes INTEGER CHECK (image_bytes >= 0),
      outcome TEXT CHECK (outcome IN ('succeeded', 'failed', 'cancelled')),
      error TEXT,
      cancel_requested_at INTEGER,
      image_removed_at INTEGER,
      created_at INTEGER NOT NULL,
      finished_at INTEGER,
      CHECK ((repository IS NULL) = (ref IS NULL)),
      CHECK ((repository IS NULL) = (dockerfile_content IS NOT NULL)),
      CHECK ((outcome IS NULL) = (finished_at IS NULL)),
      CHECK (outcome <> 'succeeded' OR ((commit_sha IS NOT NULL OR repository IS NULL)
        AND image_id IS NOT NULL AND image_bytes IS NOT NULL)),
      CHECK (image_removed_at IS NULL OR outcome = 'succeeded')
    ) STRICT`,
  `CREATE TABLE unit_source (
      unit_id TEXT NOT NULL REFERENCES unit (id),
      place TEXT NOT NULL CHECK (place IN ('current', 'previous')),
      image_ref TEXT NOT NULL,
      image_digest TEXT NOT NULL,
      build_id TEXT REFERENCES build (id),
      ref TEXT,
      deploy_id TEXT,
      deployed_at INTEGER NOT NULL,
      CHECK (ref IS NULL OR build_id IS NOT NULL),
      PRIMARY KEY (unit_id, place)
    ) STRICT, WITHOUT ROWID`,
  `INSERT INTO build (id, project_id, repository, ref, context, dockerfile, integration_id,
      operation_id, actor, commit_sha, image_id, manifest_digest, image_bytes, outcome, error,
      cancel_requested_at, image_removed_at, created_at, finished_at)
    SELECT id, project_id, repository, ref, context, dockerfile, integration_id, operation_id,
      actor, commit_sha, image_id, manifest_digest, image_bytes, outcome, error,
      cancel_requested_at, image_removed_at, created_at, finished_at FROM kept_build`,
  `INSERT INTO build_arg (build_id, name, value, secret_version_id)
    SELECT build_id, name, value, secret_version_id FROM kept_build_arg`,
  `INSERT INTO unit_source (unit_id, place, image_ref, image_digest, build_id, ref, deploy_id,
      deployed_at)
    SELECT unit_id, place, image_ref, image_digest, build_id, ref, deploy_id, deployed_at
    FROM kept_unit_source`,
  `DROP TABLE kept_unit_source`,
  `DROP TABLE kept_build_arg`,
  `DROP TABLE kept_build`,
  `CREATE INDEX build_image ON build (image_id)
    WHERE image_id IS NOT NULL AND image_removed_at IS NULL`,
  `CREATE INDEX build_project ON build (project_id, created_at, id)`,
  `CREATE INDEX build_deployable ON build (project_id, created_at, id)
    WHERE outcome = 'succeeded' AND image_removed_at IS NULL`,
];

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), {
    concurrency: 1,
    discard: true,
  });
});
