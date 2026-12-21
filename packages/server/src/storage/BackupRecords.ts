/**
 * Shared SQL helpers for backup lifecycle state (restore pins, deletion claims, tombstones, and
 * events), used by both backup deletion and volume deletion so they stay consistent.
 */
import { Access, type Events, Ids } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient, type Statement } from "effect/sql";

import { resourceDeleted } from "#events/Drafts.ts";
import * as Rows from "#store/Rows.ts";

import { workScopeOf } from "./VolumeRows.ts";

export const BackupState = Schema.Literals(["running", "done", "failed", "deleting", "missing"]);

export const BackupKind = Schema.Literals(["scheduled", "manual", "safety", "export", "uploaded"]);
export type BackupKind = typeof BackupKind.Type;

/** Checks whether an unfinished restore reads `backup` (mirrors `backups_pinned` for clear errors). */
export const restoringFrom = (sql: SqlClient.SqlClient, backup: Statement.Fragment) => sql`
  EXISTS (
    SELECT 1 FROM operation o WHERE o.finished_at IS NULL AND o.source_backup_id = ${backup}
  )
`;

/**
 * Checks whether `backup` is pinned as a volume's pre-restore recovery point. Retention never
 * deletes a pinned backup; only manual deletion or a subsequent successful restore releases it.
 */
export const pinnedBeforeRestore = (sql: SqlClient.SqlClient, backup: Statement.Fragment) => sql`
  EXISTS (
    SELECT 1 FROM volume v WHERE v.restore_safety_id = ${backup} AND v.deleted_at IS NULL
  )
`;

/**
 * Pins `safety` as `volume`'s pre-restore recovery point before a restore modifies the volume.
 * Keeps any existing pin from an earlier failed restore unless a unit mounting the volume started
 * afterward (retries never start a unit, so they preserve the original pin).
 */
export const pinBeforeRestore = (volume: Ids.VolumeId, safety: Ids.BackupId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      UPDATE volume SET restore_safety_id = ${safety}
      WHERE id = ${volume} AND (restore_safety_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM backup b
        WHERE b.id = volume.restore_safety_id AND b.state IN ('done', 'missing')
      ) OR EXISTS (
        SELECT 1 FROM backup b
        JOIN mount m ON m.volume_id = volume.id
        JOIN run r ON r.unit_id = m.unit_id AND r.started_at > b.created_at
        WHERE b.id = volume.restore_safety_id
      ))
    `.pipe(Effect.asVoid),
  );

/** Releases the pre-restore pin after a restore succeeds. */
export const unpinAfterRestore = (volume: Ids.VolumeId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`UPDATE volume SET restore_safety_id = NULL WHERE id = ${volume}`.pipe(Effect.asVoid),
  );

/** Releases `safety`'s pin if the restore aborted before modifying the volume. */
export const unpinUnchanged = (volume: Ids.VolumeId, safety: Ids.BackupId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      UPDATE volume SET restore_safety_id = NULL
      WHERE id = ${volume} AND restore_safety_id = ${safety}
    `.pipe(Effect.asVoid),
  );

const SeqRow = Schema.Struct({ backup_seq: Schema.Int });

/** Allocates the next capture sequence number inside the backup commit so ordering reflects capture time, not upload finish time. */
export const takeCaptureSeq = SqlClient.SqlClient.use((sql) =>
  sql`UPDATE installation SET backup_seq = backup_seq + 1 RETURNING backup_seq`.pipe(
    Rows.one(SeqRow),
    Effect.map((row) => row.backup_seq),
  ),
);

export const isRestoreSource = (backup: Ids.BackupId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`SELECT ${restoringFrom(sql, sql`${backup}`)} AS count`.pipe(Rows.count),
  ).pipe(Effect.map((count) => count > 0));

const FiledRow = Schema.Struct({ volume_id: Ids.VolumeId });

/** The volume a backup holds, read while the backup is there to name it. */
const volumeOf = (backup: Ids.BackupId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`SELECT volume_id FROM backup WHERE id = ${backup}`.pipe(
      Rows.oneOption(FiledRow),
      Effect.map(Option.map((row) => row.volume_id)),
    ),
  );

/**
 * Where a backup's events are filed: where the work on `volume` is, so the volume's one server
 * hears of it; the project once nothing names its volume.
 */
const filedOn = (project: Ids.ProjectId, volume: Option.Option<Ids.VolumeId>) =>
  Option.match(volume, {
    onNone: () => Effect.succeed<Access.TenantScope>(Access.projectScope(project)),
    onSome: (id) => workScopeOf(id, project),
  });

export const backupChanged = (
  project: Ids.ProjectId,
  backup: Ids.BackupId,
  state: typeof BackupState.Type,
  sizeBytes: number | null,
  now: number,
) =>
  Effect.map(
    Effect.flatMap(volumeOf(backup), (volume) => filedOn(project, volume)),
    (scope): Events.EventDraft => ({
      type: "backup.changed",
      at: DateTime.makeUnsafe(now),
      scope,
      resourceId: backup,
      revision: null,
      data: { state, sizeBytes },
    }),
  );

interface Named {
  readonly id: Ids.BackupId;
  readonly project_id: Ids.ProjectId;
}

export const forgetBackup = (backup: Named, now: number) =>
  SqlClient.SqlClient.use((sql) =>
    Effect.gen(function* () {
      const volume = yield* volumeOf(backup.id);
      const scope = yield* filedOn(backup.project_id, volume);
      yield* sql`DELETE FROM backup WHERE id = ${backup.id}`;
      return {
        result: undefined,
        events: [
          resourceDeleted({
            scope,
            resourceId: backup.id,
            now,
            volumeId: Option.getOrUndefined(volume),
          }),
        ],
      };
    }),
  );

/** Transitions `backup` to `deleting` unless it is `running` or pinned by an unfinished restore; returns `false` if unclaimed. */
export const claimDeletion = (backup: Named, now: number) =>
  SqlClient.SqlClient.use((sql) =>
    Effect.gen(function* () {
      const rows = yield* sql`
        UPDATE backup SET state = 'deleting'
        WHERE id = ${backup.id} AND state <> 'running' AND NOT ${restoringFrom(sql, sql`${backup.id}`)}
        RETURNING id
      `;
      return {
        result: rows.length > 0,
        events:
          rows.length > 0
            ? [yield* backupChanged(backup.project_id, backup.id, "deleting", null, now)]
            : [],
      };
    }),
  );

const VolumeBackupRow = Schema.Struct({
  id: Ids.BackupId,
  project_id: Ids.ProjectId,
  kind: BackupKind,
  state: BackupState,
  pinned: Schema.Int,
});

export const backupsHolding = (volume: Ids.VolumeId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT b.id, b.project_id, b.kind, b.state, ${restoringFrom(sql, sql`b.id`)} AS pinned
      FROM backup b
      WHERE b.volume_id = ${volume}
      ORDER BY b.seq
    `.pipe(Rows.all(VolumeBackupRow)),
  );
