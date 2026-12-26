import { Access, type Events, FileMode, Ids, OperationSteps, Runtime } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { Preparation as MountPreparation } from "@alloco/runtime/engine/VolumePresence.ts";
import {
  type ContainerGid,
  type ContainerUid,
  containerGid,
  containerUid,
} from "@alloco/runtime/host/Ownership.ts";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { type Statement } from "effect/sql";

import { freeUnder, joinBytes, SplitSum } from "#store/ByteTotals.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound, Conflict } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { VolumeBudgetExceeded } from "./StorageErrors.ts";

export const DEFAULT_VOLUMES_DIR = "/srv/alloco/volumes";

export const volumeLabels = (
  volume: Pick<VolumeRecord, "id" | "projectId" | "organisationId">,
) => ({
  [Label.volume]: volume.id,
  [Label.project]: volume.projectId,
  [Label.organisation]: volume.organisationId,
});

const DIRECTORY_MODE = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: { r: true, x: true },
});
/** Group-writable and setgid so new entries inside a shared volume inherit the share group. */
const SHARED_DIRECTORY = FileMode.dirOf({
  owner: { r: true, w: true, x: true },
  group: { r: true, w: true, x: true },
  other: { r: true, x: true },
  setgid: true,
});

export const directoryModeOf = (shared: boolean) => (shared ? SHARED_DIRECTORY : DIRECTORY_MODE);

/** Fallback block size (ext4/XFS default) when the filesystem cannot be queried. */
export const DEFAULT_BLOCK_BYTES = 4096;

/**
 * Computes byte and inode headroom for an empty volume (caps minus the root directory's block and
 * inode). Soft quotas enforce inode caps too so zero-byte files cannot exhaust filesystem inodes.
 */
export const emptyRoomOf = (volume: VolumeRecord, blockBytes: number) => ({
  bytes: Math.max(0, volume.capBytes - blockBytes),
  inodes: inodeCapOf(volume.capBytes) - 1,
  blockBytes,
});

/** Completed preparation phases for an allocation; each phase runs once and is never undone. */
export const PreparationSchema = Schema.Struct({
  directory: Schema.optionalKey(Schema.Boolean),
  /** `soft` when project quotas are unavailable; usage is walked and enforced at start/write time. */
  quota: Schema.optionalKey(Schema.Literals(["hard", "soft"])),
  /** Last byte cap applied to the kernel quota; differs from `volumes.cap_bytes` until `reconcileQuota` runs. */
  appliedCapBytes: Schema.optionalKey(Schema.Int),
  /** Volume revision last confirmed applied to the kernel quota (catches A -> B -> A bounce-backs). */
  appliedCapRevision: Schema.optionalKey(Schema.Int),
  ...MountPreparation.fields,
});
export type Preparation = typeof PreparationSchema.Type;

export interface Allocation {
  readonly id: Ids.AllocationId;
  readonly directory: string;
  readonly quotaProjectId: number | null;
  readonly preparation: Preparation;
  readonly createdAt: DateTime.Utc;
}

export interface Mounter {
  readonly unitId: Ids.UnitId;
  readonly unitName: string;
  readonly projectId: Ids.ProjectId;
  readonly target: string;
  readonly readOnly: boolean;
}

export interface VolumeOwner {
  readonly uid: ContainerUid;
  readonly gid: ContainerGid;
}

export interface VolumeRecord {
  readonly incomplete: Runtime.Volume["incomplete"];
  readonly earlierRestoreSafety: Ids.BackupId | null;
  readonly id: Ids.VolumeId;
  readonly projectId: Ids.ProjectId;
  readonly organisationId: Ids.OrgId;
  readonly name: string;
  readonly capBytes: number;
  /** `null` until adopted by the first mounting unit. */
  readonly owner: VolumeOwner | null;
  readonly shareGroupGid: ContainerGid | null;
  readonly backupPolicyId: Ids.BackupPolicyId | null;
  /** Why it has no policy on purpose. Always `null` while it has one. */
  readonly backupsSkipped: Runtime.BackupsSkipped | null;
  /** Whether volume backups include managed files (including rendered secrets). */
  readonly includeManagedFiles: boolean;
  readonly revision: number;
  readonly createdAt: DateTime.Utc;
  readonly allocation: Allocation | null;
  readonly mounters: ReadonlyArray<Mounter>;
}

const VolumeRow = Schema.Struct({
  interrupted_write: Schema.NullOr(Schema.fromJsonString(Runtime.InterruptedWrite)),
  restore_safety_id: Schema.NullOr(Ids.BackupId),
  available: Schema.Int,
  id: Ids.VolumeId,
  project_id: Ids.ProjectId,
  organisation_id: Ids.OrgId,
  name: Schema.String,
  cap_bytes: Schema.Int,
  owner_uid: Schema.NullOr(Schema.Int),
  owner_gid: Schema.NullOr(Schema.Int),
  share_group_gid: Schema.NullOr(Schema.Int),
  backup_policy_id: Schema.NullOr(Ids.BackupPolicyId),
  backups_skipped: Schema.NullOr(Runtime.BackupsSkipped),
  backup_managed_files: Schema.Literals([0, 1]),
  revision: Schema.Int,
  created_at: Schema.Int,
});

const AllocationRow = Schema.Struct({
  id: Ids.AllocationId,
  directory: Schema.String,
  quota_project_id: Schema.NullOr(Schema.Int),
  preparation_json: Schema.fromJsonString(PreparationSchema),
  created_at: Schema.Int,
});

const MountRow = Schema.Struct({
  unit_id: Ids.UnitId,
  unit_name: Schema.String,
  project_id: Ids.ProjectId,
  target: Schema.String,
  read_only: Schema.Literals([0, 1]),
});

const PreparationRow = Schema.Struct({
  preparation_json: Schema.fromJsonString(PreparationSchema),
});
const BudgetRow = Schema.Struct({ budget: Schema.NullOr(Schema.Int) });
const HeldRow = Schema.Struct({ mib: SplitSum, rest: SplitSum });
const encodePreparation = Schema.encodeEffect(Schema.fromJsonString(PreparationSchema));

export const volumeChanged = (
  project: Ids.ProjectId,
  volume: Ids.VolumeId,
  revision: number | null,
  now: number,
): Events.EventDraft =>
  resourceChanged({
    scope: Access.projectScope(project),
    resourceId: volume,
    revision,
    kind: "volume",
    now,
  });

const mountersOf = (volume: Ids.VolumeId, writableOnly: boolean) =>
  ReadSql.use((sql) =>
    sql`
      SELECT m.unit_id, u.name AS unit_name, u.project_id, m.target, m.read_only
      FROM mount m JOIN unit u ON u.id = m.unit_id AND u.deleted_at IS NULL
      WHERE m.volume_id = ${volume} ${writableOnly ? sql`AND m.read_only = 0` : sql``}
      ORDER BY u.name, m.target
    `.pipe(
      Rows.all(MountRow),
      Effect.map(
        Arr.map((row): Mounter => ({
          unitId: row.unit_id,
          unitName: row.unit_name,
          projectId: row.project_id,
          target: row.target,
          readOnly: row.read_only === 1,
        })),
      ),
    ),
  );

export const writersOf = (volume: Ids.VolumeId) => mountersOf(volume, true);

export const affectedMountersOf = (volume: Ids.VolumeId) => mountersOf(volume, false);

/** Until when a server that writes to `volume` may still be starting; null if none is. */
export const startingUntil = (sql: Query, volume: Statement.Fragment) => sql`(
  SELECT max(r.ready_by) FROM mount m JOIN run r ON r.unit_id = m.unit_id
  WHERE m.volume_id = ${volume} AND m.read_only = 0
    AND r.exited_at IS NULL AND r.ready_at IS NULL
)`;

const MountingUnitRow = Schema.Struct({ unit_id: Ids.UnitId });

/**
 * Where the work on a volume is filed: its backups and restores, their history and events. On the
 * one server that mounts it, whose own roles reach the volume and so must follow that work; on its
 * project when no server or several do, since then only the project, or every server at once,
 * reaches it. Its alerts stay the project's: they outlive any server that mounts it.
 */
export const workScopeOf = (volume: Ids.VolumeId, project: Ids.ProjectId) =>
  ReadSql.use((sql) =>
    sql`SELECT DISTINCT unit_id FROM mount WHERE volume_id = ${volume}`.pipe(
      Rows.all(MountingUnitRow),
      Effect.map(([only, ...rest]): Access.TenantScope =>
        only !== undefined && rest.length === 0
          ? Access.unitScope(only.unit_id)
          : Access.projectScope(project),
      ),
    ),
  );

export const activeAllocation = (volume: Ids.VolumeId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id, directory, quota_project_id, preparation_json, created_at FROM volume_allocation
      WHERE volume_id = ${volume} AND released_at IS NULL
    `.pipe(
      Rows.oneOption(AllocationRow),
      Effect.map(
        Option.match({
          onNone: () => null,
          onSome: (row): Allocation => ({
            id: row.id,
            directory: row.directory,
            quotaProjectId: row.quota_project_id,
            preparation: row.preparation_json,
            createdAt: DateTime.makeUnsafe(row.created_at),
          }),
        }),
      ),
    ),
  );

/** Merges completed preparation phases monotonically; only `appliedCapBytes`/`appliedCapRevision` update later. */
export const recordPreparation = Effect.fn("Volumes.recordPreparation")(function* (
  allocation: Ids.AllocationId,
  done: Preparation,
) {
  const sql = yield* WriteSql;
  const row = yield* sql`
    SELECT preparation_json FROM volume_allocation WHERE id = ${allocation}
  `.pipe(Rows.oneOption(PreparationRow));
  const recorded = Option.match(row, { onNone: () => ({}), onSome: (r) => r.preparation_json });
  const merged = yield* Effect.orDie(encodePreparation({ ...recorded, ...done }));
  yield* sql`UPDATE volume_allocation SET preparation_json = ${merged} WHERE id = ${allocation}`;
});

export const selectVolumes = Effect.fn("Volumes.selectVolumes")(function* (
  where: ReturnType<Query["and"]>,
) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT v.id, v.project_id, p.organisation_id, v.name, v.cap_bytes, v.owner_uid, v.owner_gid,
      v.share_group_gid, v.backup_policy_id, CASE
        WHEN v.backups_elsewhere THEN 'elsewhere' WHEN v.backups_not_needed THEN 'not_needed'
      END AS backups_skipped, v.backup_managed_files,
      v.interrupted_write, v.restore_safety_id,
      EXISTS(SELECT 1 FROM backup WHERE id = v.restore_safety_id AND state = 'done') AS available,
      v.revision, v.created_at
    FROM volume v JOIN project p ON p.id = v.project_id AND p.deleted_at IS NULL
    WHERE v.deleted_at IS NULL AND ${where} ORDER BY v.name
  `.pipe(Rows.all(VolumeRow));
  return yield* Effect.forEach(
    rows,
    (row) =>
      Effect.map(
        Effect.all([activeAllocation(row.id), affectedMountersOf(row.id)], { concurrency: 1 }),
        ([allocation, mounters]): VolumeRecord => ({
          id: row.id,
          projectId: row.project_id,
          organisationId: row.organisation_id,
          name: row.name,
          capBytes: row.cap_bytes,
          owner:
            row.owner_uid === null || row.owner_gid === null
              ? null
              : { uid: containerUid(row.owner_uid), gid: containerGid(row.owner_gid) },
          shareGroupGid: row.share_group_gid === null ? null : containerGid(row.share_group_gid),
          earlierRestoreSafety: row.interrupted_write === null ? row.restore_safety_id : null,
          incomplete:
            row.interrupted_write === null
              ? undefined
              : {
                  ...row.interrupted_write,
                  safety: row.restore_safety_id,
                  available: row.available === 1,
                },
          backupPolicyId: row.backup_policy_id,
          backupsSkipped: row.backups_skipped,
          includeManagedFiles: row.backup_managed_files === 1,
          revision: row.revision,
          createdAt: DateTime.makeUnsafe(row.created_at),
          allocation,
          mounters,
        }),
      ),
    { concurrency: 1 },
  );
});

export const requireComplete = Effect.fn("Volumes.requireComplete")(function* (
  target: { readonly volume: Ids.VolumeId } | { readonly unit: Ids.UnitId },
) {
  const sql = yield* ReadSql;
  const where =
    "volume" in target
      ? sql`v.id = ${target.volume}`
      : sql`v.id IN (SELECT volume_id FROM mount WHERE unit_id = ${target.unit})`;
  const found = yield* sql`
    SELECT id FROM volume v WHERE ${where} AND interrupted_write IS NOT NULL LIMIT 1
  `.pipe(Rows.oneOption(Schema.Struct({ id: Ids.VolumeId })), Effect.orDie);
  if (Option.isSome(found))
    return yield* Conflict.make({
      code: "volume_incomplete",
      detail: `Volume ${found.value.id} may have incomplete files. Restore a backup or review the files and run alloco volume accept-files ${found.value.id}.`,
    });
});

export const recordWrite = Effect.fn("Volumes.recordWrite")(function* (
  volume: Ids.VolumeId,
  operation: Ids.OperationId,
  kind: (typeof Runtime.InterruptedWrite.Type)["kind"],
  source: Ids.BackupId | null = null,
) {
  const sql = yield* WriteSql;
  const now = yield* Clock.currentTimeMillis;
  const mark = sql`json_object('operation',${operation},'kind',${kind},'source',${source},'since',${now})`;
  const rows = yield* sql`
    UPDATE volume SET interrupted_write = coalesce(interrupted_write, ${mark}),
      restore_safety_id = CASE WHEN interrupted_write IS NULL THEN (
        SELECT checkpoint_json ->> '$.input.backupId' FROM operation_step
        WHERE operation_id = ${operation} AND tag = ${OperationSteps.BACKUP.store} AND state = 'done'
          AND checkpoint_json ->> '$.input.kind' = 'safety' AND checkpoint_json ->> '$.input.volumeId' = ${volume}
      ) ELSE restore_safety_id END,
      revision = revision + 1, updated_at = ${now}
    WHERE id = ${volume} AND (interrupted_write IS NULL OR ${kind} = 'restore')
    RETURNING project_id, revision
  `.pipe(Rows.all(Changed));
  return rows.map((row) => volumeChanged(row.project_id, volume, row.revision, now));
});

const Changed = Schema.Struct({ project_id: Ids.ProjectId, revision: Schema.Int });
export const finishWrite = Effect.fn("Volumes.finishWrite")(function* (
  target: { readonly volume: Ids.VolumeId } | { readonly operation: Ids.OperationId },
) {
  const sql = yield* WriteSql;
  const now = yield* Clock.currentTimeMillis;
  const where =
    "volume" in target
      ? sql`id = ${target.volume}`
      : sql`interrupted_write ->> '$.operation' = ${target.operation}`;
  const rows = yield* sql`
    UPDATE volume SET interrupted_write = NULL, restore_safety_id = NULL,
      revision = revision + 1, updated_at = ${now}
    WHERE ${where} AND interrupted_write IS NOT NULL
    RETURNING id, project_id, revision
  `.pipe(Rows.all(Schema.Struct({ ...Changed.fields, id: Ids.VolumeId })));
  return rows.map((row) => volumeChanged(row.project_id, row.id, row.revision, now));
});

export const fetchVolume = (id: Ids.VolumeId) =>
  ReadSql.use((sql) => selectVolumes(sql.and([sql`v.id = ${id}`]))).pipe(
    Effect.flatMap(Rows.firstOr(() => NotFound.make({ resource: id }))),
  );

export const fetchCurrent = Effect.fn("Volumes.fetchCurrent")(function* (
  volume: Ids.VolumeId,
  revision: number,
) {
  const current = yield* fetchVolume(volume);
  if (revision !== current.revision) {
    return yield* Conflict.make({
      code: "stale_revision",
      detail: `The volume changed (revision ${current.revision}, requested ${revision}). Reload and retry.`,
    });
  }
  return current;
});

export const bumpVolume = Effect.fn("Volumes.bumpVolume")(function* (
  current: VolumeRecord,
  change: Statement.Fragment,
) {
  const sql = yield* WriteSql;
  const now = yield* Clock.currentTimeMillis;
  yield* sql`
    UPDATE volume SET ${change}, revision = revision + 1, updated_at = ${now}
    WHERE id = ${current.id}
  `;
  const updated = yield* fetchVolume(current.id);
  return {
    result: updated,
    events: [volumeChanged(current.projectId, current.id, updated.revision, now)],
  };
});

export const checkBudget = Effect.fn("Volumes.checkBudget")(function* (
  org: Ids.OrgId,
  capBytes: number,
  except: Ids.VolumeId | null,
) {
  const sql = yield* ReadSql;
  const found = yield* sql`
    SELECT budget_disk_bytes AS budget FROM organisation WHERE id = ${org}
  `.pipe(Rows.oneOption(BudgetRow));
  const budget = Option.match(found, { onNone: () => 0, onSome: (row) => row.budget });
  if (budget === null) return;
  const held = yield* sql`
    SELECT coalesce(sum(v.cap_bytes >> 20), 0) AS mib, coalesce(sum(v.cap_bytes & 1048575), 0) AS rest
    FROM volume v JOIN project p ON p.id = v.project_id
    WHERE p.organisation_id = ${org} AND p.deleted_at IS NULL AND v.deleted_at IS NULL
      AND v.id IS NOT ${except}
  `.pipe(Rows.one(HeldRow));
  const available = freeUnder(budget, joinBytes(held.mib, held.rest));
  if (capBytes > available) {
    return yield* VolumeBudgetExceeded.make({
      requestedBytes: capBytes,
      availableBytes: available,
      budgetBytes: budget,
    });
  }
});

/**
 * Where a new allocation keeps its files; the row keeps the path. The random part keeps it apart
 * from a directory this node made for the same IDs before a rollback.
 */
export const allocationDirectoryOf = (
  volumesDir: string,
  volume: Ids.VolumeId,
  allocation: Ids.AllocationId,
) => Effect.map(Ids.nonce, (nonce) => `${volumesDir}/${volume}.${allocation}.${nonce}`);

export const refuseTakenName = Effect.fn("Volumes.refuseTakenName")(function* (
  project: Ids.ProjectId,
  name: string,
) {
  const sql = yield* ReadSql;
  const taken = yield* sql`
    SELECT count(*) AS count FROM volume
    WHERE project_id = ${project} AND name = ${name} AND deleted_at IS NULL
  `.pipe(Rows.count);
  if (taken > 0) {
    return yield* Conflict.make({
      code: "name_taken",
      detail: `The project already has a volume named ${name}.`,
    });
  }
});
