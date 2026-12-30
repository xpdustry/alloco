import { Access, type Events, FileMode, Ids, OperationSteps, Runtime } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { Preparation as MountPreparation } from "@alloco/runtime/engine/VolumePresence.ts";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { type Statement } from "effect/sql";
import * as Struct from "effect/Struct";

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

/** The usual block of ext4 and XFS, for a filesystem that cannot be asked. */
export const DEFAULT_BLOCK_BYTES = 4096;

/** What fits in an empty volume, whose root directory takes one block and one inode. */
export const emptyRoomOf = (volume: VolumeRecord, blockBytes: number) => ({
  bytes: Math.max(0, volume.capBytes - blockBytes),
  inodes: inodeCapOf(volume.capBytes) - 1,
  blockBytes,
});

/** What preparing an allocation has done so far. Each phase runs once and is never undone. */
const PreparationSchema = Schema.Struct({
  directory: Schema.optionalKey(Schema.Boolean),
  /** `soft` without project quotas: alloco then measures the files itself. */
  quota: Schema.optionalKey(Schema.Literals(["hard", "soft"])),
  /** The cap and the volume revision the kernel was last given. */
  appliedCapBytes: Schema.optionalKey(Schema.Int),
  appliedCapRevision: Schema.optionalKey(Schema.Int),
  ...MountPreparation.fields,
});
export type Preparation = typeof PreparationSchema.Type;
const PreparationJson = Schema.fromJsonString(PreparationSchema);

const Allocation = Schema.Struct({
  id: Ids.AllocationId,
  directory: Schema.String,
  quotaProjectId: Schema.NullOr(Schema.Int),
  preparation: PreparationJson,
  createdAt: Schema.DateTimeUtcFromMillis,
});

const AllocationRow = Schema.Struct({ ...Allocation.fields, volumeId: Ids.VolumeId });

const Mounter = Schema.Struct({
  unitId: Ids.UnitId,
  unitName: Schema.String,
  wantsRun: Schema.BooleanFromBit,
  projectId: Ids.ProjectId,
  target: Schema.String,
  readOnly: Schema.BooleanFromBit,
});
export type Mounter = typeof Mounter.Type;
const MounterRow = Schema.Struct({ ...Mounter.fields, volumeId: Ids.VolumeId });

const VolumeOwner = Schema.Struct({ uid: Runtime.ContainerUid, gid: Runtime.ContainerGid });
export type VolumeOwner = typeof VolumeOwner.Type;

const VolumeRow = Schema.Struct({
  id: Ids.VolumeId,
  projectId: Ids.ProjectId,
  organisationId: Ids.OrgId,
  name: Schema.String,
  capBytes: Schema.Int,
  /** `null` until the first server that mounts it adopts it. */
  owner: Schema.NullOr(Schema.fromJsonString(VolumeOwner)),
  shareGroupGid: Schema.NullOr(Runtime.ContainerGid),
  backupPolicyId: Schema.NullOr(Ids.BackupPolicyId),
  /** Why it has no policy on purpose. Always `null` while it has one. */
  backupsSkipped: Schema.NullOr(Runtime.BackupsSkipped),
  includeManagedFiles: Schema.BooleanFromBit,
  revision: Schema.Int,
  createdAt: Schema.DateTimeUtcFromMillis,
  interrupted: Schema.NullOr(
    Schema.fromJsonString(
      Schema.Struct({
        operation: Schema.NullOr(Ids.OperationId),
        safety: Schema.NullOr(Ids.BackupId),
        safetyAt: Schema.NullOr(Schema.Int),
      }),
    ),
  ),
  /** The restore that holds the volume now, which can be a later one than `incomplete` names. */
  restoring: Schema.NullOr(Ids.OperationId),
});

export interface VolumeRecord extends Omit<typeof VolumeRow.Type, "interrupted"> {
  readonly incomplete: Runtime.Volume["incomplete"];
  readonly allocation: typeof Allocation.Type | null;
  readonly mounters: ReadonlyArray<Mounter>;
}

const VolumeIdRow = Schema.Struct({ id: Ids.VolumeId });
const PreparationRow = Schema.Struct({ preparation: PreparationJson });
const BudgetRow = Schema.Struct({ budget: Schema.NullOr(Schema.Int) });
const HeldRow = Schema.Struct({ held: Schema.Finite });
const MountingUnitRow = Schema.Struct({ unitId: Ids.UnitId });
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

const selectMounters = (volumes: ReadonlyArray<Ids.VolumeId>, writableOnly: boolean) =>
  ReadSql.use((sql) =>
    sql`
      SELECT m.volume_id AS "volumeId", m.unit_id AS "unitId", u.name AS "unitName", u.project_id AS "projectId", m.target,
        m.read_only AS "readOnly",
        u.wanted_state = 'running' AND u.observed_state IS NOT 'halted' AS "wantsRun"
      FROM mount m JOIN unit u ON u.id = m.unit_id AND u.deleted_at IS NULL
      WHERE ${sql.in("m.volume_id", volumes)} ${writableOnly ? sql`AND m.read_only = 0` : sql``}
      ORDER BY u.name, m.target
    `.pipe(Rows.all(MounterRow)),
  );

export const writersOf = (volume: Ids.VolumeId) => selectMounters([volume], true);

/** Until when a server that writes to `volume` may still be starting; null if none is. */
export const startingUntil = (sql: Query, volume: Statement.Fragment) => sql`(
  SELECT max(r.ready_by) FROM mount m JOIN run r ON r.unit_id = m.unit_id
  WHERE m.volume_id = ${volume} AND m.read_only = 0
    AND r.exited_at IS NULL AND r.ready_at IS NULL
)`;

/**
 * Where the work on a volume is filed: its backups and restores, their history and events. On the
 * one server that mounts it, whose own roles reach the volume and so must follow that work; on its
 * project when no server or several do, since then only the project, or every server at once,
 * reaches it. Its alerts stay the project's: they outlive any server that mounts it.
 */
export const workScopeOf = (volume: Ids.VolumeId, project: Ids.ProjectId) =>
  ReadSql.use((sql) =>
    sql`SELECT DISTINCT unit_id AS "unitId" FROM mount WHERE volume_id = ${volume}`.pipe(
      Rows.all(MountingUnitRow),
      Effect.map(([only, ...rest]): Access.TenantScope =>
        only !== undefined && rest.length === 0
          ? Access.unitScope(only.unitId)
          : Access.projectScope(project),
      ),
    ),
  );

const selectAllocations = (volumes: ReadonlyArray<Ids.VolumeId>) =>
  ReadSql.use((sql) =>
    sql`
      SELECT volume_id AS "volumeId", id, directory, quota_project_id AS "quotaProjectId", preparation_json AS preparation,
        created_at AS "createdAt"
      FROM volume_allocation WHERE ${sql.in("volume_id", volumes)} AND released_at IS NULL
    `.pipe(Rows.all(AllocationRow)),
  );

export const activeAllocation = (volume: Ids.VolumeId) =>
  Effect.map(selectAllocations([volume]), ([allocation]) => allocation ?? null);

export const recordPreparation = Effect.fn("Volumes.recordPreparation")(function* (
  allocation: Ids.AllocationId,
  done: Preparation,
) {
  const sql = yield* WriteSql;
  const row = yield* sql`
    SELECT preparation_json AS preparation FROM volume_allocation WHERE id = ${allocation}
  `.pipe(Rows.oneOption(PreparationRow));
  const recorded = Option.isSome(row) ? row.value.preparation : {};
  const merged = yield* Effect.orDie(encodePreparation({ ...recorded, ...done }));
  yield* sql`UPDATE volume_allocation SET preparation_json = ${merged} WHERE id = ${allocation}`;
});

/** With `preview`, also what a person needs to judge the files an interrupted restore left. */
export const selectVolumes = Effect.fn("Volumes.selectVolumes")(function* (
  where: Statement.Fragment,
  preview = false,
) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT v.id, v.project_id AS "projectId", p.organisation_id AS "organisationId", v.name,
      v.cap_bytes AS "capBytes", iif(v.owner_uid IS NULL OR v.owner_gid IS NULL, NULL,
        json_object('uid', v.owner_uid, 'gid', v.owner_gid)) AS owner,
      v.share_group_gid AS "shareGroupGid", v.backup_policy_id AS "backupPolicyId", CASE
        WHEN v.backups_elsewhere THEN 'elsewhere' WHEN v.backups_not_needed THEN 'not_needed'
      END AS "backupsSkipped", v.backup_managed_files AS "includeManagedFiles",
      iif(v.interrupted_write IS NULL, NULL, json_object(
        'operation', (SELECT id FROM operation WHERE id = v.interrupted_write ->> '$.operation'),
        'safety', v.restore_safety_id,
        'safetyAt',
          (SELECT created_at FROM backup WHERE id = v.restore_safety_id AND state = 'done')
      )) AS interrupted,
      (SELECT o.id FROM operation_lock l JOIN operation o ON o.id = l.operation_id
        WHERE l.resource_key = 'vol:' || v.id AND o.kind = 'volume.restore') AS restoring,
      v.revision, v.created_at AS "createdAt"
    FROM volume v JOIN project p ON p.id = v.project_id AND p.deleted_at IS NULL
    WHERE v.deleted_at IS NULL AND ${where} ORDER BY v.name
  `.pipe(Rows.all(VolumeRow));
  const ids = Arr.map(rows, ({ id }) => id);
  const allocated = yield* selectAllocations(ids);
  const allocations = new Map(
    Arr.map(allocated, (row) => [row.volumeId, Struct.omit(row, ["volumeId"])]),
  );
  const mounted = yield* selectMounters(ids, false);
  const mountersAt = Arr.groupBy(mounted, ({ volumeId }) => volumeId);
  return Arr.map(rows, ({ interrupted, ...volume }): VolumeRecord => {
    const allocation = allocations.get(volume.id) ?? null;
    const mounters = Arr.map(mountersAt[volume.id] ?? [], Struct.omit(["volumeId"]));
    const incomplete =
      interrupted === null
        ? undefined
        : {
            operation: interrupted.operation,
            safety: interrupted.safety,
            available: interrupted.safetyAt !== null,
            held: volume.restoring !== null,
            ...(preview && {
              safetyAt: interrupted.safetyAt,
              starts: Arr.dedupe(mounters.filter((m) => m.wantsRun).map((m) => m.unitName)),
            }),
          };
    return { ...volume, incomplete, allocation, mounters };
  });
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
  `.pipe(Rows.oneOption(VolumeIdRow), Effect.orDie);
  if (Option.isSome(found)) return yield* incompleteFiles(found.value.id);
});

export const incompleteFiles = (volume: Ids.VolumeId) =>
  Conflict.make({
    code: "volume_incomplete",
    detail: `Volume ${volume} may have incomplete files. Restore a backup or review the files with alloco volume accept-files ${volume}.`,
  });

export const fetchVolume = (id: Ids.VolumeId, preview = false) =>
  ReadSql.use((sql) => selectVolumes(sql`v.id = ${id}`, preview)).pipe(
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

export const recordWrite = (volume: VolumeRecord, operation: Ids.OperationId) =>
  ReadSql.use((sql) =>
    bumpVolume(
      volume,
      sql`
        interrupted_write = coalesce(interrupted_write, json_object('operation',${operation})),
        restore_safety_id = coalesce(restore_safety_id, (
          SELECT checkpoint_json ->> '$.input.backupId' FROM operation_step
          WHERE operation_id = ${operation} AND tag = ${OperationSteps.BACKUP.store} AND state = 'done'
            AND checkpoint_json ->> '$.input.kind' = 'safety' AND checkpoint_json ->> '$.input.volumeId' = ${volume.id}
        ))`,
    ),
  );

export const clearWrite = (volume: VolumeRecord) =>
  ReadSql.use((sql) => bumpVolume(volume, sql`interrupted_write = NULL, restore_safety_id = NULL`));

export const checkBudget = Effect.fn("Volumes.checkBudget")(function* (
  org: Ids.OrgId,
  capBytes: number,
  except: Ids.VolumeId | null,
) {
  const sql = yield* ReadSql;
  const [found] = yield* sql`
    SELECT budget_disk_bytes AS budget FROM organisation WHERE id = ${org}
  `.pipe(Rows.all(BudgetRow));
  const budget = found === undefined ? 0 : found.budget;
  if (budget === null) return;
  const { held } = yield* sql`
    SELECT total(v.cap_bytes) AS held
    FROM volume v JOIN project p ON p.id = v.project_id
    WHERE p.organisation_id = ${org} AND p.deleted_at IS NULL AND v.deleted_at IS NULL
      AND v.id IS NOT ${except}
  `.pipe(Rows.one(HeldRow));
  const available = Math.max(0, budget - held);
  if (capBytes > available) {
    return yield* VolumeBudgetExceeded.make({
      requestedBytes: capBytes,
      availableBytes: available,
      budgetBytes: budget,
    });
  }
});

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
