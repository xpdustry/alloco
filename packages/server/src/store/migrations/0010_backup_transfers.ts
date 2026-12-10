import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/** 0001's triggers on `backup`, and on other tables that name it, recreated verbatim. */
const TRIGGERS: ReadonlyArray<string> = [
  `CREATE TRIGGER backup_seq AFTER INSERT ON backup WHEN NEW.seq IS NULL
   BEGIN
     UPDATE installation SET backup_seq = backup_seq + 1;
     UPDATE backup SET seq = (SELECT backup_seq FROM installation) WHERE id = NEW.id;
   END`,
  `CREATE TRIGGER backup_restore_source BEFORE INSERT ON operation
   WHEN NEW.source_backup_id IS NOT NULL AND NOT EXISTS (
     SELECT 1 FROM backup WHERE id = NEW.source_backup_id AND state = 'done'
   )
   BEGIN SELECT RAISE (ABORT, 'only a finished backup is restored'); END`,
  `CREATE TRIGGER backup_pinned BEFORE UPDATE OF state ON backup
   WHEN OLD.state = 'done' AND NEW.state <> 'done' AND EXISTS (
     SELECT 1 FROM operation WHERE finished_at IS NULL AND source_backup_id = OLD.id
   )
   BEGIN SELECT RAISE (ABORT, 'a restore still reads this backup'); END`,
  `CREATE TRIGGER volume_keep_backups BEFORE UPDATE OF deleted_at ON volume
   WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND EXISTS (
     SELECT 1 FROM backup
     WHERE volume_id = OLD.id AND state NOT IN ('failed', 'deleting')
   )
   BEGIN SELECT RAISE (ABORT, 'the volume still has backups'); END`,
];

const statements: ReadonlyArray<string> = [
  // SQLite cannot change a CHECK, so `backup` is rebuilt. Triggers on other tables that name it
  // would fail the rename, so they go first and come back with the rest.
  `DROP TRIGGER backup_restore_source`,
  `DROP TRIGGER volume_keep_backups`,
  // Dropping `backup` deletes its rows, which would clear these pins (ON DELETE SET NULL).
  `CREATE TEMP TABLE backup_pin AS
   SELECT id, restore_safety_id FROM volume WHERE restore_safety_id IS NOT NULL`,
  `CREATE TABLE backup_next (
    id TEXT PRIMARY KEY CHECK (id GLOB 'bak_*'),
    project_id TEXT NOT NULL REFERENCES project (id),
    backup_policy_id TEXT REFERENCES backup_policy (id),
    -- The volume backed up, and its name then: it may be gone since.
    volume_id TEXT NOT NULL REFERENCES volume (id),
    volume_name TEXT NOT NULL,
    destination_json TEXT NOT NULL CHECK (json_valid(destination_json)),
    -- The S3 integration destination_json names: the archive is reached through it until the row
    -- goes, so the integration stays until then.
    destination_integration_id TEXT GENERATED ALWAYS AS (
      destination_json ->> '$.integrationId'
    ) STORED REFERENCES integration (id),
    -- 'export' and 'uploaded' are transfers kept on the node for a while, never restore points
    -- alloco took: an export is a copy for download, an upload an archive someone sent.
    kind TEXT NOT NULL CHECK (kind IN ('scheduled', 'manual', 'safety', 'export', 'uploaded')),
    -- What the archive is, as stored. NULL only while an upload arrives.
    format TEXT CHECK (format IN ('tar', 'tar.gz', 'tar.bz2', 'tar.xz', 'tar.zst', 'zip')),
    object_key TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('running', 'done', 'failed', 'deleting', 'missing')),
    -- For an arriving upload, its declared length: it is done only once exactly that arrived.
    size_bytes INTEGER CHECK (size_bytes >= 0),
    sha256 TEXT,
    -- Whether its copy held the volume's managed files: its volume's setting when it was taken.
    managed_files INTEGER NOT NULL DEFAULT 0 CHECK (managed_files IN (0, 1)),
    -- The actor who sent an upload.
    uploaded_by TEXT,
    -- The order backups were taken in, whatever the wall clock said: allocated from
    -- installation.backup_seq when the copy finishes.
    seq INTEGER UNIQUE,
    created_at INTEGER NOT NULL,
    finished_at INTEGER,
    -- When a transfer is deleted.
    expires_at INTEGER,
    CHECK (state NOT IN ('done', 'missing')
      OR (size_bytes IS NOT NULL AND sha256 IS NOT NULL AND format IS NOT NULL)),
    CHECK ((kind IN ('export', 'uploaded')) = (expires_at IS NOT NULL)),
    CHECK ((kind = 'uploaded') = (uploaded_by IS NOT NULL)),
    CHECK (kind NOT IN ('export', 'uploaded') OR (backup_policy_id IS NULL AND managed_files = 0
      AND destination_json ->> '$.kind' = 'local'))
  ) STRICT`,
  `INSERT INTO backup_next (id, project_id, backup_policy_id, volume_id, volume_name,
     destination_json, kind, format, object_key, state, size_bytes, sha256, managed_files, seq,
     created_at, finished_at)
   SELECT id, project_id, backup_policy_id, volume_id, volume_name, destination_json, kind,
     CASE WHEN object_key LIKE '%.tar.zst' THEN 'tar.zst' ELSE 'tar' END,
     object_key, state, size_bytes, sha256, managed_files, seq, created_at, finished_at
   FROM backup`,
  `DROP TABLE backup`,
  `ALTER TABLE backup_next RENAME TO backup`,
  `UPDATE volume SET restore_safety_id = (
     SELECT restore_safety_id FROM backup_pin WHERE backup_pin.id = volume.id
   ) WHERE id IN (SELECT id FROM backup_pin)`,
  `DROP TABLE backup_pin`,
  `CREATE INDEX backup_project ON backup (project_id, created_at)`,
  `CREATE INDEX backup_volume ON backup (volume_id, seq)`,
  `CREATE INDEX backup_integration ON backup (destination_integration_id)
   WHERE destination_integration_id IS NOT NULL`,
  ...TRIGGERS,
  // One upload arrives into a volume at a time: the row is its lock.
  `CREATE UNIQUE INDEX backup_upload_arriving ON backup (volume_id)
   WHERE kind = 'uploaded' AND state = 'running'`,
  `CREATE INDEX backup_expiry ON backup (expires_at) WHERE expires_at IS NOT NULL`,
  // A restore pins only the safety backup it took first, never a transfer.
  `CREATE TRIGGER volume_safety_kind BEFORE UPDATE OF restore_safety_id ON volume
   WHEN NEW.restore_safety_id IS NOT NULL AND NOT EXISTS (
     SELECT 1 FROM backup WHERE id = NEW.restore_safety_id AND kind = 'safety'
   )
   BEGIN SELECT RAISE (ABORT, 'only a safety backup is pinned'); END`,
];

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), {
    concurrency: 1,
    discard: true,
  });
});
