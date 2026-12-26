import { Backups as Wire, Ids } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { type Statement } from "effect/sql";

import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound } from "#store/StoreErrors.ts";

import { BackupKind, BackupState } from "./BackupRecords.ts";
import { StoredDestination } from "./BackupTargets.ts";
import { BackupRow as StepBackupRow } from "./StoredBackups.ts";

export const Row = Schema.Struct({
  id: Ids.BackupId,
  project_id: Ids.ProjectId,
  backup_policy_id: Schema.NullOr(Ids.BackupPolicyId),
  kind: BackupKind,
  volume_id: Ids.VolumeId,
  volume_name: Schema.String,
  destination_json: Schema.fromJsonString(StoredDestination),
  object_key: Schema.String,
  state: BackupState,
  size_bytes: Schema.NullOr(Schema.Int),
  sha256: Schema.NullOr(Schema.String),
  managed_files: Schema.Literals([0, 1]),
  unsaved: Schema.Literals([0, 1]),
  format: Schema.NullOr(Wire.ArchiveFormat),
  created_at: Schema.Int,
  finished_at: Schema.NullOr(Schema.Int),
  expires_at: Schema.NullOr(Schema.Int),
});

export type Row = typeof Row.Type;

export const OrgRow = Schema.Struct({ organisation_id: Ids.OrgId });

const SweptRow = Schema.Struct({
  ...StepBackupRow.fields,
  organisation_id: Ids.OrgId,
  volume_id: Ids.VolumeId,
});

export type SweptRow = typeof SweptRow.Type;

export const recordOf = (row: Row): Wire.Backup => ({
  id: row.id,
  projectId: row.project_id,
  policyId: row.backup_policy_id,
  kind: row.kind,
  volume: { id: row.volume_id, name: row.volume_name },
  destination: row.destination_json,
  state: row.state,
  sizeBytes: row.size_bytes,
  sha256: row.sha256,
  includesManagedFiles: row.managed_files === 1,
  saveUnconfirmed: row.unsaved === 1,
  format: row.format,
  createdAt: DateTime.makeUnsafe(row.created_at),
  finishedAt: row.finished_at === null ? null : DateTime.makeUnsafe(row.finished_at),
  expiresAt: row.expires_at === null ? null : DateTime.makeUnsafe(row.expires_at),
});

export const selectRows = (where: (sql: Query) => Statement.Fragment) =>
  ReadSql.use(
    (sql) => sql`
      SELECT id, project_id, backup_policy_id, kind, volume_id, volume_name, destination_json,
        object_key, state, size_bytes, sha256, managed_files, unsaved, format, created_at, finished_at,
        expires_at
      FROM backup WHERE ${where(sql)} ORDER BY seq DESC
    `,
  );

export const rowOf = (backup: Ids.BackupId) =>
  selectRows((sql) => sql`id = ${backup}`).pipe(
    Rows.oneOr(Row, () => NotFound.make({ resource: backup })),
  );

/**
 * Every backup with its organisation and volume, in any state. `where` filters on the `b` alias.
 */
export const sweptRows = (where: (sql: Query) => Statement.Fragment) =>
  ReadSql.use((sql) =>
    sql`
      SELECT b.id, b.project_id, b.kind, b.state, b.object_key, b.destination_json, b.size_bytes,
        b.sha256, b.unsaved, b.seq, b.created_at, j.organisation_id, b.volume_id
      FROM backup b JOIN project j ON j.id = b.project_id
      WHERE ${where(sql)}
      ORDER BY b.seq DESC
    `.pipe(Rows.all(SweptRow)),
  );
