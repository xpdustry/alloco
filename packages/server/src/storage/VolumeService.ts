import { Access, Ids, Ownership, Retention, type Runtime } from "@alloco/contract";
import { resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as ByHand from "@alloco/runtime/engine/ByHand.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { EngineFailure } from "@alloco/runtime/engine/EngineErrors.ts";
import { objectName } from "@alloco/runtime/engine/Labels.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import type { HostFsError, QuotaError } from "@alloco/runtime/host/HostErrors.ts";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import { QuotaGuard } from "@alloco/runtime/host/QuotaGuard.ts";
import { archiveTally } from "@alloco/worker/Tar.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { Forbidden } from "#access/AccessErrors.ts";
import type { Check } from "#access/AccessPolicy.ts";
import {
  Authorizer,
  type ReadFailure,
  type Refusal,
  type RunFailure,
  type Seen,
} from "#access/Authorizer.ts";
import type { Actor, Principal } from "#access/PrincipalLoader.ts";
import { backupsHolding, claimDeletion } from "#backups/BackupRecords.ts";
import * as AppliedContainers from "#catalog/AppliedContainers.ts";
import * as Locks from "#ops/Locks.ts";
import { OperationBusy } from "#ops/OperationErrors.ts";
import { fileHistory } from "#ops/OperationHistory.ts";
import { type CommitFailure, CommitCoordinator } from "#store/Commit.ts";
import * as EndedAlerts from "#store/EndedAlerts.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { type StoreFailure, NotFound, Conflict, Invalid } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as QuietVolume from "./QuietVolume.ts";
import {
  type Unmeasured,
  VolumeBudgetExceeded,
  VolumeHasBackups,
  VolumeUnmeasurable,
} from "./StorageErrors.ts";
import * as VolumeQuota from "./VolumeQuota.ts";
import {
  activeAllocation,
  allocationDirectoryOf,
  bumpVolume,
  clearWrite,
  checkBudget,
  DEFAULT_VOLUMES_DIR,
  fetchCurrent,
  fetchVolume,
  refuseTakenName,
  selectVolumes,
  type VolumeRecord,
  volumeChanged,
} from "./VolumeRows.ts";

/** Fallback root entry for an unprepared volume whose directory has not been created yet. */
const EMPTY_ROOT = { type: "directory", size: 0, uid: 0, gid: 0, nlink: 2, inode: "" } as const;

export interface VolumeCreate {
  readonly name: string;
  readonly capBytes: number;
  /** Optional initial owner UID; if omitted, the first mounting unit adopts the volume. */
  readonly ownerUid?: number | undefined;
  readonly ownerGid?: number | undefined;
  readonly shareGroupGid?: number | null | undefined;
}

export interface Usage {
  readonly volumeId: Ids.VolumeId;
  readonly name: string;
  readonly bytesUsed: number;
  readonly inodesUsed: number;
  readonly capBytes: number;
  /** `"quota"` from kernel project quotas, `"walk"` from the cached soft-limit walk. */
  readonly source: "quota" | "walk";
  /** Present when the walk hit a limit; counts are partial and the volume is treated as full. */
  readonly unmeasured?: Unmeasured;
}

type MeasureFailure = NotFound | QuotaError | HostFsError | StoreFailure;

interface Shape {
  readonly list: (
    principal: Principal,
    project: Ids.ProjectId,
  ) => Effect.Effect<Seen<ReadonlyArray<VolumeRecord>>, ReadFailure<Forbidden | NotFound>>;
  readonly get: (
    principal: Principal,
    volume: Ids.VolumeId,
    preview?: boolean,
  ) => Effect.Effect<Seen<VolumeRecord>, ReadFailure<Forbidden | NotFound>>;
  /** Records the volume and its initial allocation; host preparation runs in a separate operation. */
  readonly create: (
    principal: Principal,
    project: Ids.ProjectId,
    input: VolumeCreate,
  ) => Effect.Effect<
    VolumeRecord,
    RunFailure<Invalid | VolumeBudgetExceeded | NotFound | Conflict>
  >;
  /**
   * Updates the volume cap live (refused below current usage). Commits first, then applies the
   * hard quota via `reconcileQuota`; repeating the current cap is idempotent so retries can
   * re-apply a failed kernel update without tripping optimistic concurrency.
   */
  readonly updateCap: (
    principal: Principal,
    volume: Ids.VolumeId,
    input: { readonly capBytes: number; readonly revision: number },
  ) => Effect.Effect<
    VolumeRecord,
    | RunFailure<Invalid | Conflict | VolumeBudgetExceeded | NotFound>
    | MeasureFailure
    | VolumeQuota.QuotaFailure
  >;
  /**
   * Applies the latest committed cap to the kernel quota, serialized per volume and looping if a
   * newer cap commits mid-call. Host I/O never runs inside a DB transaction.
   */
  readonly reconcileQuota: (volume: Ids.VolumeId) => Effect.Effect<void, VolumeQuota.QuotaFailure>;
  /** Runs `accept`, then files in History who did it. */
  readonly acceptDirectory: <E>(
    principal: Principal,
    volume: Ids.VolumeId,
    accept: Effect.Effect<void, E>,
  ) => Effect.Effect<void, E | RunFailure<Invalid | NotFound>>;
  readonly acceptFiles: (
    principal: Principal,
    volume: Ids.VolumeId,
    revision: number,
    wake: (id: Ids.UnitId) => Effect.Effect<void>,
  ) => Effect.Effect<VolumeRecord, RunFailure<NotFound | Conflict | OperationBusy>>;
  /**
   * Attaches or detaches (`null`) a backup policy and toggles `includeManagedFiles`. Without a
   * policy, `backupsSkipped` says why that is on purpose; attaching a policy clears it. Enabling
   * managed files also requires project secret-reveal access because rendered secrets may land in
   * the volume. Idempotent when the requested settings already match.
   */
  readonly setBackupPolicy: (
    principal: Principal,
    volume: Ids.VolumeId,
    input: {
      readonly backupPolicyId: Ids.BackupPolicyId | null;
      readonly backupsSkipped?: Runtime.BackupsSkipped | null | undefined;
      readonly includeManagedFiles?: boolean | undefined;
      readonly revision: number;
    },
  ) => Effect.Effect<VolumeRecord, RunFailure<NotFound | Conflict>>;
  /**
   * Reconciles any volume whose committed cap has not yet been applied to the kernel quota. A
   * volume whose kernel call fails is logged once per errno and retried on the next call.
   */
  readonly reconcilePendingQuotas: Effect.Effect<
    ReadonlyArray<Ids.VolumeId>,
    StoreFailure | CommitFailure
  >;
  /** Gives a hard cap's limits to the kernel again; returns whether the kernel enforces them. */
  readonly reapplyQuota: (volume: Ids.VolumeId) => Effect.Effect<boolean, VolumeQuota.QuotaFailure>;
  /**
   * Tombstones the volume and removes its engine volume, host directory, and allocation. Fails if
   * any unit references it, any live container mounts it, or backups exist without `deleteBackups`.
   * Claimed backup IDs return for the caller to purge; incomplete host/engine cleanup retries in
   * `finishDeletes`.
   */
  readonly delete: (
    principal: Principal,
    volume: Ids.VolumeId,
    input: { readonly deleteBackups: boolean },
  ) => Effect.Effect<
    ReadonlyArray<Ids.BackupId>,
    | RunFailure<NotFound | Conflict | OperationBusy | VolumeHasBackups>
    | Refusal
    | Invalid
    | EngineFailure
    | StoreFailure
  >;
  /** Retries host/engine cleanup for tombstoned volumes with remaining active allocations. */
  readonly finishDeletes: Effect.Effect<ReadonlyArray<Ids.VolumeId>, StoreFailure>;
  /** The size of each volume when `measureUsage` last counted all of it. Measures nothing itself. */
  readonly lastSizes: Effect.Effect<ReadonlyMap<Ids.VolumeId, number>>;
  /** Measures usage via kernel project quota when hard quotas are active, else via cached walk. */
  readonly measureUsage: (volume: Ids.VolumeId) => Effect.Effect<Usage, MeasureFailure>;
  /**
   * Estimates upper-bound backup archive size via a fresh walk (counting sparse files at full
   * apparent size). Fails if the walk cannot complete rather than returning a partial size.
   */
  readonly measureArchive: (
    volume: Ids.VolumeId,
  ) => Effect.Effect<number, MeasureFailure | VolumeUnmeasurable>;
  readonly isOverCap: (volume: Ids.VolumeId) => Effect.Effect<boolean, MeasureFailure>;
  /**
   * Lists a unit's writable volumes over a cap that alloco itself holds, for the start gate and the
   * watchdog: never one the kernel caps or may cap.
   */
  readonly overCapVolumes: (
    unit: Ids.UnitId,
  ) => Effect.Effect<ReadonlyArray<Usage>, MeasureFailure>;
}

export class Volumes extends Context.Service<Volumes, Shape>()("alloco/storage/Volumes") {}

const usageOverCap = (usage: Usage) =>
  usage.unmeasured !== undefined ||
  usage.bytesUsed > usage.capBytes ||
  usage.inodesUsed > inodeCapOf(usage.capBytes);

const CapRow = Schema.Struct({ id: Ids.VolumeId, cap_bytes: Schema.Int });

/**
 * Which of the `measured` volumes are over the caps saved now. The saved mounts have no say: a
 * running container keeps a mount removed since until it restarts.
 */
export const stillOverCap = (measured: ReadonlyArray<Usage>) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id, cap_bytes FROM volume
      WHERE deleted_at IS NULL AND ${sql.in(
        "id",
        Arr.map(measured, (usage) => usage.volumeId),
      )}
    `.pipe(
      Rows.all(CapRow),
      Effect.map((volumes) => {
        const caps = new Map(Arr.map(volumes, (volume) => [volume.id, volume.cap_bytes]));
        return Arr.filter(measured, (usage) => {
          const capBytes = caps.get(usage.volumeId);
          return capBytes !== undefined && usageOverCap({ ...usage, capBytes });
        });
      }),
    ),
  );

const VolumeIdRow = Schema.Struct({ id: Ids.VolumeId });

const unitNames = (units: ReadonlyArray<Ids.UnitId>) =>
  units.length === 0
    ? Effect.succeed(new Map<Ids.UnitId, string>())
    : ReadSql.use((sql) =>
        sql`SELECT id, name FROM unit WHERE ${sql.in("id", units)}`.pipe(
          Rows.all(Schema.Struct({ id: Ids.UnitId, name: Schema.String })),
          Effect.map((rows) => new Map(Arr.map(rows, (row) => [row.id, row.name] as const))),
        ),
      );

const encodeAcceptance = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ volume: Ids.VolumeId })),
);

const fileAcceptance = Effect.fnUntraced(function* (
  actor: Actor,
  { id: volume, projectId }: Pick<VolumeRecord, "id" | "projectId">,
  verb: "volume.acceptDirectory" | "volume.acceptFiles",
) {
  const now = yield* Clock.currentTimeMillis;
  const detail = yield* encodeAcceptance({ volume }).pipe(Effect.orDie);
  const scope = Access.projectScope(projectId);
  return yield* fileHistory(actor, { id: null, scope }, verb, detail, now);
});

const requireIdle = Effect.fnUntraced(function* (id: Ids.VolumeId) {
  const sql = yield* ReadSql;
  const lock = Locks.volumeLock(id);
  const locked = yield* sql`
    SELECT count(*) AS count FROM operation_lock WHERE resource_key = ${lock}
  `.pipe(Rows.count);
  if (locked > 0) return yield* OperationBusy.make({ locks: [lock] });
});

const claimForDelete = Effect.fn("Volumes.claimForDelete")(function* (
  current: VolumeRecord,
  deleteBackups: boolean,
  now: number,
) {
  if (current.mounters.length > 0) {
    const mounters = Arr.dedupeWith(current.mounters, (a, b) => a.unitId === b.unitId);
    return yield* Conflict.make({
      code: "volume_in_use",
      detail: `The volume is still mounted by ${Arr.join(
        Arr.map(mounters, (mounter) => mounter.unitName),
        ", ",
      )}. Unmount it first.`,
    });
  }
  yield* requireIdle(current.id);
  const backups = yield* backupsHolding(current.id);
  if (backups.some((backup) => backup.kind === "uploaded" && backup.state === "running")) {
    return yield* Conflict.make({
      code: "volume_in_use",
      detail: "An archive is being uploaded into this volume. Wait for it, or cancel it, first.",
    });
  }
  const kept = Arr.filter(
    backups,
    (backup) => !Retention.isTransfer(backup.kind) && backup.state !== "failed",
  );
  if (kept.length > 0 && !deleteBackups) {
    return yield* VolumeHasBackups.make({ backups: kept.length });
  }
  // Exports and uploads always go with their volume.
  const doomed = deleteBackups
    ? backups
    : Arr.filter(backups, (backup) => Retention.isTransfer(backup.kind));
  if (doomed.some((backup) => backup.state === "running")) {
    return yield* Conflict.make({
      code: "volume_in_use",
      detail: "A backup is running. Wait for it to finish before deleting the volume.",
    });
  }
  if (doomed.some((backup) => backup.pinned > 0)) {
    return yield* Conflict.make({
      code: "backup_in_use",
      detail: "A restore is using a backup. Wait for it to finish before deleting the volume.",
    });
  }
  yield* WriteSql.use(
    (write) => write`UPDATE volume SET restore_safety_id = NULL WHERE id = ${current.id}`,
  );
  const claims = yield* Effect.forEach(doomed, (backup) => claimDeletion(backup, now), {
    concurrency: 1,
  });
  return {
    ids: Arr.map(doomed, (backup) => backup.id),
    events: Arr.flatMap(claims, (claim) => claim.events),
  };
});

const OrgRow = Schema.Struct({ organisation_id: Ids.OrgId });
const ProjectRow = Schema.Struct({ project_id: Ids.ProjectId });

const checkSizes = (input: { readonly capBytes: number }) =>
  Number.isSafeInteger(input.capBytes) && input.capBytes > 0
    ? Effect.void
    : Effect.fail(
        Invalid.make({
          code: "invalid_volume",
          detail: "The volume cap must be a positive whole number of bytes.",
        }),
      );

const checkOwner = (input: VolumeCreate) => {
  const unowned = input.ownerUid === undefined && input.ownerGid === undefined;
  const owned =
    input.ownerUid !== undefined &&
    input.ownerGid !== undefined &&
    Ownership.isContainerUid(input.ownerUid) &&
    Ownership.isContainerGid(input.ownerGid);
  const shared =
    input.shareGroupGid === undefined ||
    input.shareGroupGid === null ||
    Ownership.isContainerGid(input.shareGroupGid);
  return (unowned || owned) && shared
    ? Effect.void
    : Effect.fail(
        Invalid.make({
          code: "invalid_volume",
          detail:
            "Set both the owner UID and GID, or leave both blank. Owner and share group IDs must be valid unsigned container IDs.",
        }),
      );
};

export interface Options {
  readonly volumesDir?: string;
}

const make = Effect.fn("Volumes.make")(function* (options: Options = {}) {
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const engine = yield* Engine;
  const host = yield* Host;
  const quotaGuard = yield* QuotaGuard;
  const volumesDir = options.volumesDir ?? DEFAULT_VOLUMES_DIR;

  const list: Shape["list"] = (principal, project) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        const scope = Access.projectScope(project);
        yield* viewer.reached(scope);
        const found = yield* ReadSql.use((sql) =>
          selectVolumes(sql.and([sql`v.project_id = ${project}`])),
        );
        const whole = yield* viewer.decide({ action: "config.read", targets: { scope } });
        if (whole.status === "allow") return found;
        return yield* Effect.filter(found, (volume) =>
          Effect.map(
            viewer.decide({ action: "volume.read", targets: { volume: volume.id } }),
            (decision) => decision.status === "allow",
          ),
        );
      }),
    );

  const get: Shape["get"] = Effect.fnUntraced(function* (principal, volume, preview = false) {
    const seen = yield* authorizer.read(principal, (viewer) =>
      Effect.andThen(viewer.require("volume.read", { volume }), fetchVolume(volume, preview)),
    );
    const { incomplete, allocation } = seen.value;
    if (!preview || incomplete === undefined || allocation === null) return seen;
    let files = 0;
    const measured = yield* host
      .walkTree(allocation.directory, (_, entry) => {
        if (entry.type === "file") files++;
      })
      .pipe(Effect.option);
    if (Option.isNone(measured) || measured.value.unmeasured !== undefined) return seen;
    return { ...seen, value: { ...seen.value, incomplete: { ...incomplete, files } } };
  });

  const create: Shape["create"] = (principal, project, input) =>
    authorizer.run(
      principal,
      "volume.create",
      { project },
      Effect.fn("Volumes.create")(function* (proof) {
        const sql = yield* WriteSql;
        const target = proof.targets.project;
        yield* checkSizes(input);
        yield* checkOwner(input);
        const owning = yield* sql`
          SELECT organisation_id FROM project WHERE id = ${target} AND deleted_at IS NULL
        `.pipe(Rows.oneOr(OrgRow, () => NotFound.make({ resource: target })));
        yield* refuseTakenName(target, input.name);
        yield* checkBudget(owning.organisation_id, input.capBytes, null);
        const id = yield* Ids.make("vol");
        const allocation = yield* Ids.make("val");
        const quotaProject = yield* VolumeQuota.nextQuotaProject;
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          INSERT INTO volume
            (id, project_id, name, cap_bytes, owner_uid, owner_gid, share_group_gid, created_at,
              updated_at)
          VALUES (${id}, ${target}, ${input.name}, ${input.capBytes}, ${input.ownerUid ?? null},
            ${input.ownerGid ?? null}, ${input.shareGroupGid ?? null}, ${now}, ${now})
        `;
        const directory = yield* allocationDirectoryOf(volumesDir, id, allocation);
        yield* sql`
          INSERT INTO volume_allocation (id, volume_id, directory, quota_project_id, created_at)
          VALUES (${allocation}, ${id}, ${directory}, ${quotaProject}, ${now})
        `;
        const created = yield* fetchVolume(id);
        return {
          result: created,
          events: [volumeChanged(target, id, created.revision, now)],
        };
      }),
    );

  const allocated = Effect.fn("Volumes.allocated")(function* (id: Ids.VolumeId) {
    const volume = yield* readDb.read(fetchVolume(id));
    const allocation = volume.allocation;
    if (allocation === null) return yield* NotFound.make({ resource: id });
    return { volume, allocation };
  });

  /**
   * The volume's usage, and whether alloco itself holds its cap. It does not for a volume the kernel
   * caps, nor for a hard one while the quota verdict is pending: the kernel may hold that cap.
   */
  const measured = Effect.fn("Volumes.measured")(function* (id: Ids.VolumeId) {
    const verdict = yield* quotaGuard.verdict;
    const { volume, allocation } = yield* allocated(id);
    const base = { volumeId: id, name: volume.name, capBytes: volume.capBytes };
    // Before preparation creates the directory, nothing exists on disk yet; once prepared, a
    // missing directory must surface as a HostFsError rather than reading as zero.
    if (allocation.preparation.directory !== true) {
      const usage: Usage = { ...base, bytesUsed: 0, inodesUsed: 0, source: "walk" };
      return { usage, enforced: true };
    }
    const hard = allocation.preparation.quota === "hard" && allocation.quotaProjectId !== null;
    if (hard && Option.getOrElse(verdict, () => false)) {
      const quota = yield* host
        .getVolumeQuotaUsage(allocation.directory, allocation.quotaProjectId)
        .pipe(Effect.asSome, Effect.catchTags({ QuotaUnavailable: () => Effect.succeedNone }));
      if (Option.isSome(quota)) {
        const { bytesUsed, inodesUsed } = quota.value;
        const usage: Usage = { ...base, bytesUsed, inodesUsed, source: "quota" };
        return { usage, enforced: false };
      }
    }
    const walked = yield* host.walkDiskUsage(allocation.directory);
    const usage: Usage = {
      ...base,
      bytesUsed: walked.bytesUsed,
      inodesUsed: walked.inodesUsed,
      source: "walk",
      ...(walked.unmeasured === undefined ? {} : { unmeasured: walked.unmeasured }),
    };
    return { usage, enforced: !hard || Option.isSome(verdict) };
  });

  const sizes = new Map<Ids.VolumeId, number>();

  const measureUsage: Shape["measureUsage"] = (id) =>
    measured(id).pipe(
      Effect.map(({ usage }) => usage),
      Effect.tap((usage) =>
        Effect.sync(() =>
          usage.unmeasured === undefined ? sizes.set(id, usage.bytesUsed) : sizes.delete(id),
        ),
      ),
    );

  const measureArchive: Shape["measureArchive"] = Effect.fn("Volumes.measureArchive")(
    function* (id) {
      const { allocation } = yield* allocated(id);
      const tally = archiveTally();
      if (allocation.preparation.directory !== true) {
        tally.visit(Buffer.alloc(0), EMPTY_ROOT);
        return tally.bytes();
      }
      const walked = yield* host.walkTree(allocation.directory, tally.visit);
      if (walked.unmeasured !== undefined) {
        return yield* VolumeUnmeasurable.make({ volumeId: id, unmeasured: walked.unmeasured });
      }
      return tally.bytes();
    },
  );

  const isOverCap: Shape["isOverCap"] = (id) => Effect.map(measureUsage(id), usageOverCap);

  const overCapVolumes: Shape["overCapVolumes"] = Effect.fn("Volumes.overCapVolumes")(
    function* (unit) {
      const writable = yield* readDb.read(
        ReadSql.use((sql) =>
          sql`
            SELECT m.volume_id AS id FROM mount m JOIN volume v ON v.id = m.volume_id
            WHERE m.unit_id = ${unit} AND m.read_only = 0 AND v.deleted_at IS NULL
            ORDER BY v.name
          `.pipe(Rows.all(VolumeIdRow)),
        ),
      );
      const usages = yield* Effect.forEach(writable, ({ id }) => measured(id), {
        concurrency: 1,
      });
      return Arr.filterMap(usages, ({ usage, enforced }) =>
        enforced && usageOverCap(usage) ? Result.succeed(usage) : Result.failVoid,
      );
    },
  );

  const { reconcileQuota, reconcilePendingQuotas, reapplyQuota } = yield* VolumeQuota.make;

  const updateCap: Shape["updateCap"] = Effect.fn("Volumes.updateCap")(
    function* (principal, volume, input) {
      yield* checkSizes(input);
      // Authorize before touching host disk so unauthorized callers cannot trigger a walk. Resizing
      // is decided by itself: whoever may resize a volume need not read its servers' settings.
      yield* authorizer.admits(principal, [{ action: "volume.update", targets: { volume } }]);
      const usage = yield* measureUsage(volume);
      const ran = yield* authorizer.run(
        principal,
        "volume.update",
        { volume },
        Effect.fn("Volumes.updateCapBody")(function* (proof) {
          const sql = yield* ReadSql;
          const found = yield* fetchVolume(proof.targets.volume);
          if (found.capBytes === input.capBytes) return { result: found };
          const current = yield* fetchCurrent(proof.targets.volume, input.revision);
          if (input.capBytes < usage.bytesUsed) {
            return yield* Conflict.make({
              code: "cap_below_usage",
              detail: `The volume uses ${usage.bytesUsed} bytes. Choose a cap of at least that size.`,
            });
          }
          const inodesCap = inodeCapOf(input.capBytes);
          if (inodesCap < usage.inodesUsed) {
            return yield* Conflict.make({
              code: "cap_below_usage",
              detail: `The volume has ${usage.inodesUsed} entries. A ${input.capBytes} byte cap allows ${inodesCap}. Increase the cap or remove files.`,
            });
          }
          yield* checkBudget(current.organisationId, input.capBytes, current.id);
          return yield* bumpVolume(current, sql`cap_bytes = ${input.capBytes}`);
        }),
      );
      yield* reconcileQuota(volume);
      return ran;
    },
  );

  const setBackupPolicy: Shape["setBackupPolicy"] = Effect.fn("Volumes.setBackupPolicy")(
    function* (principal, volume, input) {
      const includes = input.includeManagedFiles;
      const reveal = includes === true ? yield* revealIn(volume) : [];
      return yield* authorizer.run(
        principal,
        "volume.setBackupPolicy",
        { volume },
        Effect.fn("Volumes.setBackupPolicyBody")(function* (proof) {
          const sql = yield* ReadSql;
          const policy = input.backupPolicyId;
          const found = yield* fetchVolume(proof.targets.volume);
          const include = includes ?? found.includeManagedFiles;
          const { backupsSkipped = found.backupsSkipped } = input;
          const skipped = policy === null ? backupsSkipped : null;
          if (
            policy === found.backupPolicyId &&
            skipped === found.backupsSkipped &&
            include === found.includeManagedFiles
          ) {
            return { result: found };
          }
          const current = yield* fetchCurrent(proof.targets.volume, input.revision);
          if (policy !== null) {
            // Treat another organization's policy as not found to avoid leaking its existence.
            const owning = yield* sql`
            SELECT organisation_id FROM backup_policy WHERE id = ${policy} AND deleted_at IS NULL
          `.pipe(Rows.oneOption(OrgRow));
            if (Option.isNone(owning) || owning.value.organisation_id !== current.organisationId) {
              return yield* NotFound.make({ resource: policy });
            }
          }
          return yield* bumpVolume(
            current,
            sql`backup_policy_id = ${policy}, backups_not_needed = ${skipped === null ? 0 : 1},
              backups_elsewhere = ${skipped === "elsewhere" ? 1 : 0},
              backup_managed_files = ${include ? 1 : 0}`,
          );
        }),
        { additionalChecks: reveal },
      );
    },
  );

  /**
   * Extra checks required to enable `includeManagedFiles`: caller must be able to reveal secrets
   * for the volume's project, since any unit in the project may render secrets into it.
   */
  const revealIn = (volume: Ids.VolumeId) =>
    readDb
      .read(
        ReadSql.use((sql) =>
          sql`SELECT project_id FROM volume WHERE id = ${volume}`.pipe(Rows.all(ProjectRow)),
        ),
      )
      .pipe(
        Effect.map(
          Arr.map((row): Check => ({
            action: "secret.reveal",
            targets: { scope: Access.projectScope(row.project_id) },
          })),
        ),
      );

  const targetOf = Effect.fn("Volumes.targetOf")(function* (volume: Ids.VolumeId) {
    const allocation = yield* readDb.read(activeAllocation(volume));
    if (allocation === null) return null;
    return {
      allocation,
      target: {
        volumeId: volume,
        engineVolume:
          allocation.preparation.engineVolume ?? objectName(engine.installation, volume),
        directory: allocation.directory,
      },
    };
  });

  const refuseLiveMounters = Effect.fn("Volumes.refuseLiveMounters")(function* (
    volume: Ids.VolumeId,
  ) {
    const backing = yield* targetOf(volume);
    if (backing === null) return;
    // `ALLOCO_NODE_CONTAINER` comes from node configuration; a malformed value is a defect.
    const recorded = yield* readDb.read(AppliedContainers.all);
    const mounters = yield* QuietVolume.liveMounters(engine, [backing.target], recorded).pipe(
      Effect.catchTags({ ConfigError: Effect.die }),
    );
    if (mounters.length === 0) return;
    const units = Arr.dedupe(
      Arr.filterMap(mounters, (m) => Result.fromNullishOr(m.unit, () => undefined)),
    );
    const names = yield* readDb.read(unitNames(units));
    const servers = Arr.map(units, (unit) => names.get(unit) ?? unit);
    const others = Arr.filter(mounters, (mounter) => mounter.unit === null);
    return yield* Conflict.make({
      code: "volume_in_use",
      detail:
        servers.length > 0
          ? `${Arr.join(servers, ", ")} still ${servers.length === 1 ? "uses" : "use"} this volume. Restart ${servers.length === 1 ? "it" : "them"}, then delete the volume.`
          : `Container ${Arr.join(
              Arr.map(others, (mounter) => mounter.name),
              ", ",
            )} has this volume mounted. Remove it, then delete the volume: ${ByHand.removal(Arr.map(others, (mounter) => mounter.containerId))}`,
    });
  });

  // Remove engine volume and host directory before releasing the allocation so failures retry cleanly.
  const finishDelete = Effect.fn("Volumes.finishDelete")(function* (volume: Ids.VolumeId) {
    const backing = yield* targetOf(volume);
    if (backing === null) return;
    const { allocation } = backing;
    const name = backing.target.engineVolume;
    yield* engine.removeVolume(name).pipe(
      Effect.catchTags({
        // Its files are on a disk that is away. They are deleted once it is back.
        EngineNotFound: (error) => (error.refused === undefined ? Effect.void : Effect.fail(error)),
      }),
    );
    yield* host.removeTree(allocation.directory);
    yield* host.invalidateDiskUsageCache(allocation.directory);
    const now = yield* Clock.currentTimeMillis;
    yield* commits.commit(
      WriteSql.use((sql) =>
        Effect.as(
          sql`
            UPDATE volume_allocation SET released_at = ${now}
            WHERE id = ${allocation.id} AND released_at IS NULL
          `,
          { result: undefined },
        ),
      ),
    );
  });

  const remove: Shape["delete"] = Effect.fn("Volumes.delete")(function* (principal, volume, input) {
    // Authorize first so rejected callers do not learn which containers mount the volume.
    yield* authorizer.admits(principal, [{ action: "volume.delete", targets: { volume } }]);
    yield* refuseLiveMounters(volume);
    const claimed = yield* authorizer.run(
      principal,
      "volume.delete",
      { volume },
      Effect.fn("Volumes.deleteBody")(function* (proof) {
        const sql = yield* WriteSql;
        const current = yield* fetchVolume(proof.targets.volume);
        const now = yield* Clock.currentTimeMillis;
        const claims = yield* claimForDelete(current, input.deleteBackups, now);
        const [, alerts] = yield* EndedAlerts.during(sql`
            UPDATE volume SET deleted_at = ${now}, updated_at = ${now} WHERE id = ${current.id}
          `);
        return {
          result: claims.ids,
          events: [
            ...claims.events,
            ...alerts,
            resourceDeleted({
              scope: Access.projectScope(current.projectId),
              resourceId: current.id,
              now,
            }),
          ],
        };
      }),
    );
    // Best-effort cleanup; any leftover engine/host state is retried by `finishDeletes`.
    yield* finishOrLeave(volume);
    return claimed;
  });

  const finishOrLeave = (volume: Ids.VolumeId) =>
    finishDelete(volume).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.as(
          // A disk can be away for weeks, and every sweep tries again.
          Effect.logWithLevel(error._tag === "EngineNotFound" ? "Debug" : "Warn")(
            "a deleted volume's data stays until the next sweep",
            error,
          ),
          false,
        ),
      ),
    );

  const finishDeletes: Shape["finishDeletes"] = Effect.gen(function* () {
    const pending = yield* readDb.read(
      ReadSql.use((sql) =>
        sql`
          SELECT v.id FROM volume v JOIN volume_allocation a ON a.volume_id = v.id
          WHERE v.deleted_at IS NOT NULL AND a.released_at IS NULL ORDER BY v.id
        `.pipe(Rows.all(VolumeIdRow)),
      ),
    );
    // Process independently so one busy volume does not block cleaning up the rest.
    const finished = yield* Effect.filter(pending, ({ id }) => finishOrLeave(id), {
      concurrency: 1,
    });
    return Arr.map(finished, ({ id }) => id);
  });

  return Volumes.of({
    list,
    get,
    create,
    updateCap,
    acceptDirectory: Effect.fnUntraced(function* (principal, volume, accept) {
      const action = "volume.acceptDirectory";
      yield* authorizer.admits(principal, [{ action, targets: { volume } }]);
      yield* accept;
      yield* authorizer.run(
        principal,
        action,
        { volume },
        Effect.fnUntraced(function* ({ actor, targets }) {
          const current = yield* fetchVolume(targets.volume);
          const history = yield* fileAcceptance(actor, current, action);
          return { result: undefined, events: [history] };
        }),
      );
    }),
    acceptFiles: (principal, volume, revision, wake) =>
      authorizer.run(
        principal,
        "volume.restore",
        { volume },
        Effect.fnUntraced(function* (proof) {
          const current = yield* fetchCurrent(proof.targets.volume, revision);
          yield* requireIdle(current.id);
          if (current.incomplete === undefined) return { result: current };
          const { result, events } = yield* clearWrite(current);
          const history = yield* fileAcceptance(proof.actor, current, "volume.acceptFiles");
          return {
            result,
            events: [...events, history],
            hotUpdates: current.mounters.filter((m) => m.wantsRun).map((m) => wake(m.unitId)),
          };
        }),
      ),
    setBackupPolicy,
    reconcileQuota,
    reconcilePendingQuotas,
    reapplyQuota,
    delete: remove,
    finishDeletes,
    lastSizes: Effect.sync(() => new Map(sizes)),
    measureUsage,
    measureArchive,
    isOverCap,
    overCapVolumes,
  });
});

export const layer = (options?: Options) => Layer.effect(Volumes, make(options));
