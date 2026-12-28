/**
 * Shared SQL helpers for backup lifecycle state (restore pins, deletion claims, tombstones, and
 * events), used by both backup deletion and volume deletion so they stay consistent.
 */
import { Access, type Events, Ids } from "@alloco/contract";
import { resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { type Statement } from "effect/sql";

import { volumeChanged, workScopeOf } from "#storage/VolumeRows.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as Archive from "./Archive.ts";

export const BackupState = Schema.Literals(["running", "done", "failed", "deleting", "missing"]);

export const BackupKind = Schema.Literals(["scheduled", "manual", "safety", "export", "uploaded"]);
export type BackupKind = typeof BackupKind.Type;

/** Checks whether an unfinished restore reads `backup` (mirrors `backups_pinned` for clear errors). */
export const restoringFrom = (sql: Query, backup: Statement.Fragment) => sql`
  EXISTS (
    SELECT 1 FROM operation o WHERE o.finished_at IS NULL AND o.source_backup_id = ${backup}
  )
`;

/**
 * Checks whether `backup` is pinned as a volume's pre-restore recovery point. Retention never
 * deletes a pinned backup; restore or explicit acceptance releases it.
 */
export const pinnedBeforeRestore = (sql: Query, backup: Statement.Fragment) => sql`
  EXISTS (
    SELECT 1 FROM volume v WHERE v.restore_safety_id = ${backup} AND v.deleted_at IS NULL
    UNION ALL
    SELECT 1 FROM operation_step s JOIN operation o ON o.id = s.operation_id
    WHERE o.finished_at IS NULL AND s.checkpoint_json ->> '$.input.kind' = 'safety'
      AND s.checkpoint_json ->> '$.input.backupId' = ${backup}
  )
`;

const SeqRow = Schema.Struct({ backup_seq: Schema.Int });

/** Allocates the next capture sequence number inside the backup commit so ordering reflects capture time, not upload finish time. */
export const takeCaptureSeq = WriteSql.use((sql) =>
  sql`UPDATE installation SET backup_seq = backup_seq + 1 RETURNING backup_seq`.pipe(
    Rows.one(SeqRow),
    Effect.map((row) => row.backup_seq),
  ),
);

export const isRestoreSource = (backup: Ids.BackupId) =>
  ReadSql.use((sql) =>
    sql`SELECT ${restoringFrom(sql, sql`${backup}`)} AS count`.pipe(Rows.count),
  ).pipe(Effect.map((count) => count > 0));

const FiledRow = Schema.Struct({ volume_id: Ids.VolumeId });

/** The volume a backup holds, read while the backup is there to name it. */
const volumeOf = (backup: Ids.BackupId) =>
  ReadSql.use((sql) =>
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

const PinningRow = Schema.Struct({ id: Ids.VolumeId, revision: Schema.Int });

/** A volume says whether its safety backup is there, so losing or finding the archive changes it. */
export const archiveChanged = Effect.fnUntraced(function* (
  row: {
    readonly id: Ids.BackupId;
    readonly project_id: Ids.ProjectId;
    readonly size_bytes: number | null;
  },
  state: "done" | "missing",
  now: number,
) {
  const sql = yield* ReadSql;
  const pinning = yield* sql`
    SELECT id, revision FROM volume
    WHERE restore_safety_id = ${row.id} AND interrupted_write IS NOT NULL AND deleted_at IS NULL
  `.pipe(Rows.all(PinningRow));
  return [
    yield* backupChanged(row.project_id, row.id, state, row.size_bytes, now),
    ...Arr.map(pinning, ({ id, revision }) => volumeChanged(row.project_id, id, revision, now)),
  ];
});

interface Named {
  readonly id: Ids.BackupId;
  readonly project_id: Ids.ProjectId;
}

export const forgetBackup = (backup: Named, now: number) =>
  WriteSql.use((sql) =>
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

const Deletion = Schema.Struct({ state: BackupState, pinned: Schema.Int });

/** Transitions `backup` to `deleting` unless it is `running` or pinned by an unfinished restore; returns `false` if unclaimed. */
export const claimDeletion = (backup: Named, now: number) =>
  WriteSql.use((sql) =>
    Effect.gen(function* () {
      const current = yield* sql`
        SELECT b.state, (${restoringFrom(sql, sql`b.id`)} OR ${pinnedBeforeRestore(sql, sql`b.id`)}) AS pinned
        FROM backup b WHERE b.id = ${backup.id}
      `.pipe(Rows.oneOption(Deletion));
      if (
        Option.isNone(current) ||
        !Archive.canDelete(current.value.state, current.value.pinned !== 0)
      )
        return { result: false, events: [] };
      yield* sql`UPDATE backup SET state = 'deleting' WHERE id = ${backup.id}`;
      return {
        result: true,
        events: [yield* backupChanged(backup.project_id, backup.id, "deleting", null, now)],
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
  ReadSql.use((sql) =>
    sql`
      SELECT b.id, b.project_id, b.kind, b.state, ${restoringFrom(sql, sql`b.id`)} AS pinned
      FROM backup b
      WHERE b.volume_id = ${volume}
      ORDER BY b.seq
    `.pipe(Rows.all(VolumeBackupRow)),
  );
