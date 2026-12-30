import { Access, Ids, Retention, type Runtime } from "@alloco/contract";
import { resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as ByHand from "@alloco/runtime/engine/ByHand.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { objectName } from "@alloco/runtime/engine/Labels.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import { QuotaGuard } from "@alloco/runtime/host/QuotaGuard.ts";
import { archiveTally } from "@alloco/worker/Tar.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { Authorizer } from "#access/Authorizer.ts";
import { actorKey, type Principal } from "#access/PrincipalLoader.ts";
import { backupsHolding, claimDeletion } from "#backups/BackupRecords.ts";
import * as AppliedContainers from "#catalog/AppliedContainers.ts";
import { fileHistory } from "#ops/HistoryEntries.ts";
import * as Locks from "#ops/Locks.ts";
import { OperationBusy } from "#ops/OperationErrors.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as EndedAlerts from "#store/EndedAlerts.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound, Conflict } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as QuietVolume from "./QuietVolume.ts";
import { type Unmeasured, VolumeHasBackups, VolumeUnmeasurable } from "./StorageErrors.ts";
import * as VolumeQuota from "./VolumeQuota.ts";
import {
  activeAllocation,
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

/** The root of a volume whose directory is not there yet. */
const EMPTY_ROOT = { type: "directory", size: 0, uid: 0, gid: 0, nlink: 2, inode: "" } as const;

export interface Usage {
  readonly volumeId: Ids.VolumeId;
  readonly name: string;
  readonly bytesUsed: number;
  readonly inodesUsed: number;
  readonly capBytes: number;
  /** Whether the kernel counted, or alloco walked the files, perhaps some time ago. */
  readonly source: "quota" | "walk";
  /** Why the walk stopped early. The counts are then partial, and the volume counts as full. */
  readonly unmeasured?: Unmeasured;
}

const usageOverCap = (usage: Usage) =>
  usage.unmeasured !== undefined ||
  usage.bytesUsed > usage.capBytes ||
  usage.inodesUsed > inodeCapOf(usage.capBytes);

const VolumeIdRow = Schema.Struct({ id: Ids.VolumeId });
const CapRow = Schema.Struct({ id: Ids.VolumeId, capBytes: Schema.Int });
const NameRow = Schema.Struct({ name: Schema.String });
const OrgRow = Schema.Struct({ organisationId: Ids.OrgId });
const ProjectRow = Schema.Struct({ projectId: Ids.ProjectId });

/**
 * Which of the `measured` volumes are over the caps saved now. The saved mounts have no say: a
 * running container keeps a mount removed since until it restarts.
 */
export const stillOverCap = (measured: ReadonlyArray<Usage>) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id, cap_bytes AS "capBytes" FROM volume
      WHERE deleted_at IS NULL AND ${sql.in(
        "id",
        measured.map((usage) => usage.volumeId),
      )}
    `.pipe(
      Rows.all(CapRow),
      Effect.map((volumes) => {
        const caps = new Map(volumes.map((volume) => [volume.id, volume.capBytes]));
        return measured.filter((usage) => {
          const capBytes = caps.get(usage.volumeId);
          return capBytes !== undefined && usageOverCap({ ...usage, capBytes });
        });
      }),
    ),
  );

const inUse = (detail: string) => Conflict.make({ code: "volume_in_use", detail });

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
    const units = current.mounters.map((mounter) => mounter.unitName);
    return yield* inUse(`The volume is still mounted by ${units.join(", ")}. Unmount it first.`);
  }
  yield* requireIdle(current.id);
  const backups = yield* backupsHolding(current.id);
  if (backups.some((backup) => backup.kind === "uploaded" && backup.state === "running")) {
    return yield* inUse(
      "An archive is being uploaded into this volume. Wait for it, or cancel it, first.",
    );
  }
  // Exports and uploads always go with their volume.
  const isTransfer = ({ kind }: (typeof backups)[number]) => Retention.isTransfer(kind);
  const kept = backups.filter((backup) => !isTransfer(backup) && backup.state !== "failed");
  if (kept.length > 0 && !deleteBackups) {
    return yield* VolumeHasBackups.make({ backups: kept.length });
  }
  const doomed = deleteBackups ? backups : backups.filter(isTransfer);
  if (doomed.some((backup) => backup.state === "running")) {
    return yield* inUse("A backup is running. Wait for it to finish before deleting the volume.");
  }
  if (doomed.some((backup) => backup.pinned > 0)) {
    return yield* Conflict.make({
      code: "backup_in_use",
      detail: "A restore is using a backup. Wait for it to finish before deleting the volume.",
    });
  }
  const sql = yield* WriteSql;
  yield* sql`UPDATE volume SET restore_safety_id = NULL WHERE id = ${current.id}`;
  const claims = yield* Effect.forEach(doomed, (backup) => claimDeletion(backup, now), {
    concurrency: 1,
  });
  return {
    ids: Arr.map(doomed, (backup) => backup.id),
    events: Arr.flatMap(claims, (claim) => claim.events),
  };
});

interface NewVolume {
  readonly volumeId: Ids.VolumeId;
  readonly name: string;
  readonly capBytes: number;
  readonly ownerUid?: number | undefined;
  readonly ownerGid?: number | undefined;
  readonly shareGroupGid?: number | null | undefined;
}

/** Records a volume and where its files will be. An operation prepares the directory later. */
export const insertVolume = Effect.fn("Volumes.insertVolume")(function* (
  project: { readonly id: Ids.ProjectId; readonly organisationId: Ids.OrgId },
  volume: NewVolume,
  volumesDir: string,
  now: number,
) {
  const sql = yield* WriteSql;
  yield* refuseTakenName(project.id, volume.name);
  yield* checkBudget(project.organisationId, volume.capBytes, null);
  yield* sql`
    INSERT INTO volume
      (id, project_id, name, cap_bytes, owner_uid, owner_gid, share_group_gid, created_at, updated_at)
    VALUES (${volume.volumeId}, ${project.id}, ${volume.name}, ${volume.capBytes},
      ${volume.ownerUid ?? null}, ${volume.ownerGid ?? null}, ${volume.shareGroupGid ?? null},
      ${now}, ${now})
  `;
  const allocation = yield* Ids.make("val");
  const quotaProject = yield* VolumeQuota.nextQuotaProject;
  // The nonce keeps it apart from a directory made for the same IDs before the node was rolled back.
  const nonce = yield* Ids.nonce;
  yield* sql`
    INSERT INTO volume_allocation (id, volume_id, directory, quota_project_id, created_at)
    VALUES (${allocation}, ${volume.volumeId}, ${`${volumesDir}/${volume.volumeId}.${allocation}.${nonce}`},
      ${quotaProject}, ${now})
  `;
});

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
  const quotas = yield* VolumeQuota.make;

  const list = (principal: Principal, project: Ids.ProjectId) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        const sql = yield* ReadSql;
        const scope = Access.projectScope(project);
        yield* viewer.reached(scope);
        const found = yield* selectVolumes(sql`v.project_id = ${project}`);
        return yield* viewer.allowedVolumes("volume.read", found);
      }),
    );

  /** The volumes of each of `projects` the caller reaches. */
  const listOf = (principal: Principal, projects: ReadonlyArray<Ids.ProjectId>) =>
    authorizer.read(
      principal,
      Effect.fn("Volumes.listOf")(function* (viewer) {
        const sql = yield* ReadSql;
        const reached = yield* viewer.reachable(projects.map(Access.projectScope));
        const seen = Arr.dedupe(projects).filter((id) => reached.has(Access.projectScope(id)));
        const found = yield* selectVolumes(sql.in("v.project_id", seen));
        const readable = yield* viewer.allowedVolumes("volume.read", found);
        const volumesAt = Arr.groupBy(readable, ({ projectId }) => projectId);
        return seen.map((projectId) => ({ projectId, volumes: volumesAt[projectId] ?? [] }));
      }),
    );

  const get = Effect.fn("Volumes.get")(function* (
    principal: Principal,
    volume: Ids.VolumeId,
    preview: boolean = false,
  ) {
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

  const create = (
    principal: Principal,
    project: Ids.ProjectId,
    input: Omit<NewVolume, "volumeId">,
  ) =>
    authorizer.run(
      principal,
      "volume.create",
      { project },
      Effect.fn("Volumes.create")(function* () {
        const sql = yield* ReadSql;
        const { organisationId } = yield* sql`
          SELECT organisation_id AS "organisationId" FROM project
          WHERE id = ${project} AND deleted_at IS NULL
        `.pipe(Rows.oneOr(OrgRow, () => NotFound.make({ resource: project })));
        const id = yield* Ids.make("vol");
        const now = yield* Clock.currentTimeMillis;
        yield* insertVolume(
          { id: project, organisationId },
          { ...input, volumeId: id },
          volumesDir,
          now,
        );
        const created = yield* fetchVolume(id);
        return { result: created, events: [volumeChanged(project, id, created.revision, now)] };
      }),
    );

  const allocated = Effect.fn("Volumes.allocated")(function* (id: Ids.VolumeId) {
    const volume = yield* readDb.read(fetchVolume(id));
    const { allocation } = volume;
    if (allocation === null) return yield* NotFound.make({ resource: id });
    return { volume, allocation };
  });

  /** The usage of a volume, and whether alloco has to hold its cap: the kernel does not and may not. */
  const measured = (id: Ids.VolumeId) => Effect.flatMap(allocated(id), measureAllocated);

  const measureAllocated = Effect.fn("Volumes.measured")(function* ({
    volume,
    allocation,
  }: Effect.Success<ReturnType<typeof allocated>>) {
    const { id } = volume;
    const verdict = yield* quotaGuard.verdict;
    const { preparation, quotaProjectId } = allocation;
    const base = { volumeId: id, name: volume.name, capBytes: volume.capBytes };
    // A directory that preparation made and is gone is a fault, not an empty volume.
    if (preparation.directory !== true) {
      const usage: Usage = { ...base, bytesUsed: 0, inodesUsed: 0, source: "walk" };
      return { usage, enforced: true };
    }
    const hard = preparation.quota === "hard" && quotaProjectId !== null;
    if (hard && Option.getOrElse(verdict, () => false)) {
      const counted = yield* host
        .getVolumeQuotaUsage(allocation.directory, quotaProjectId)
        .pipe(Effect.asSome, Effect.catchTags({ QuotaUnavailable: () => Effect.succeedNone }));
      if (Option.isSome(counted)) {
        const { bytesUsed, inodesUsed } = counted.value;
        const usage: Usage = { ...base, bytesUsed, inodesUsed, source: "quota" };
        return { usage, enforced: false };
      }
    }
    const { bytesUsed, inodesUsed, unmeasured } = yield* host.walkDiskUsage(allocation.directory);
    const usage: Usage = {
      ...base,
      bytesUsed,
      inodesUsed,
      source: "walk",
      ...(unmeasured === undefined ? {} : { unmeasured }),
    };
    return { usage, enforced: !hard || Option.isSome(verdict) };
  });

  const sizes = new Map<Ids.VolumeId, number>();

  const remembered = ({ usage }: Effect.Success<ReturnType<typeof measured>>) => {
    if (usage.unmeasured === undefined) sizes.set(usage.volumeId, usage.bytesUsed);
    else sizes.delete(usage.volumeId);
    return usage;
  };

  const measureUsage = Effect.fn("Volumes.measureUsage")((id: Ids.VolumeId) =>
    Effect.map(measured(id), remembered),
  );

  /** The usage of each of `ids` that the caller may read and that could be measured. */
  const measureAll = Effect.fn("Volumes.measureAll")(function* (
    principal: Principal,
    ids: ReadonlyArray<Ids.VolumeId>,
  ) {
    const { cursor, value: volumes } = yield* authorizer.read(principal, (viewer) =>
      ReadSql.use((sql) => selectVolumes(sql.in("v.id", ids))).pipe(
        Effect.flatMap((found) => viewer.allowedVolumes("volume.read", found)),
      ),
    );
    const usages = yield* Effect.forEach(
      volumes.flatMap((volume) =>
        volume.allocation === null ? [] : [{ volume, allocation: volume.allocation }],
      ),
      // Asked for alone, it says why it could not be measured.
      (each) => Effect.option(Effect.map(measureAllocated(each), remembered)),
      // Walks block the thread, so several at once only bring each closer to its time limit.
      { concurrency: 1 },
    );
    return { cursor, usages: Arr.getSomes(usages) };
  });

  /** The most bytes an archive of the volume can take, with sparse files at their full size. */
  const measureArchive = Effect.fn("Volumes.measureArchive")(function* (id: Ids.VolumeId) {
    const { allocation } = yield* allocated(id);
    const tally = archiveTally();
    if (allocation.preparation.directory !== true) {
      tally.visit(Buffer.alloc(0), EMPTY_ROOT);
      return tally.bytes();
    }
    const { unmeasured } = yield* host.walkTree(allocation.directory, tally.visit);
    if (unmeasured !== undefined) {
      return yield* VolumeUnmeasurable.make({ volumeId: id, unmeasured });
    }
    return tally.bytes();
  });

  /** The volumes `unit` can write to that are over a cap alloco itself has to hold. */
  const overCapVolumes = Effect.fn("Volumes.overCapVolumes")(function* (unit: Ids.UnitId) {
    const writable = yield* readDb.read(
      ReadSql.use((sql) =>
        sql`
          SELECT v.id FROM mount m JOIN volume v ON v.id = m.volume_id
          WHERE m.unit_id = ${unit} AND m.read_only = 0 AND v.deleted_at IS NULL ORDER BY v.name
        `.pipe(Rows.all(VolumeIdRow)),
      ),
    );
    const usages = yield* Effect.forEach(writable, ({ id }) => measured(id), { concurrency: 1 });
    return usages
      .filter(({ usage, enforced }) => enforced && usageOverCap(usage))
      .map(({ usage }) => usage);
  });

  /** Commits the cap, then gives it to the kernel. Setting the same cap again repeats only that. */
  const updateCap = Effect.fn("Volumes.updateCap")(function* (
    principal: Principal,
    volume: Ids.VolumeId,
    { capBytes, revision }: { readonly capBytes: number; readonly revision: number },
  ) {
    // Decided before the walk, so nobody without the right makes the disk work.
    yield* authorizer.admits(principal, [{ action: "volume.update", targets: { volume } }]);
    const usage = yield* measureUsage(volume);
    const inodesCap = inodeCapOf(capBytes);
    const refuse = (detail: string) => Conflict.make({ code: "cap_below_usage", detail });
    const updated = yield* authorizer.run(
      principal,
      "volume.update",
      { volume },
      Effect.fn("Volumes.updateCapBody")(function* () {
        const sql = yield* ReadSql;
        const found = yield* fetchVolume(volume);
        if (found.capBytes === capBytes) return { result: found };
        const current = yield* fetchCurrent(volume, revision);
        if (capBytes < usage.bytesUsed) {
          return yield* refuse(
            `The volume uses ${usage.bytesUsed} bytes. Choose a cap of at least that size.`,
          );
        }
        if (inodesCap < usage.inodesUsed) {
          return yield* refuse(
            `The volume has ${usage.inodesUsed} entries. A ${capBytes} byte cap allows ${inodesCap}. Increase the cap or remove files.`,
          );
        }
        yield* checkBudget(current.organisationId, capBytes, volume);
        return yield* bumpVolume(current, sql`cap_bytes = ${capBytes}`);
      }),
    );
    yield* quotas.reconcileQuota(volume);
    return updated;
  });

  /** Any server of the project may render its secrets into the volume, and so into its backups. */
  const revealIn = (volume: Ids.VolumeId) =>
    readDb
      .read(
        ReadSql.use((sql) =>
          sql`SELECT project_id AS "projectId" FROM volume WHERE id = ${volume}`.pipe(
            Rows.all(ProjectRow),
          ),
        ),
      )
      .pipe(
        Effect.map(
          Arr.map(({ projectId }) => ({
            action: "secret.reveal" as const,
            targets: { scope: Access.projectScope(projectId) },
          })),
        ),
      );

  const setBackupPolicy = Effect.fn("Volumes.setBackupPolicy")(function* (
    principal: Principal,
    volume: Ids.VolumeId,
    input: Runtime.VolumeBackupPolicyUpdate,
  ) {
    const policy = input.backupPolicyId;
    const additionalChecks = input.includeManagedFiles === true ? yield* revealIn(volume) : [];
    return yield* authorizer.run(
      principal,
      "volume.setBackupPolicy",
      { volume },
      Effect.fn("Volumes.setBackupPolicyBody")(function* () {
        const sql = yield* ReadSql;
        const found = yield* fetchVolume(volume);
        const { includeManagedFiles: include = found.includeManagedFiles } = input;
        const { backupsSkipped = found.backupsSkipped } = input;
        const skipped = policy === null ? backupsSkipped : null;
        if (
          policy === found.backupPolicyId &&
          skipped === found.backupsSkipped &&
          include === found.includeManagedFiles
        ) {
          return { result: found };
        }
        const current = yield* fetchCurrent(volume, input.revision);
        if (policy !== null) {
          // Another organisation's policy is not found, so nobody learns that it exists.
          yield* sql`
            SELECT count(*) AS count FROM backup_policy WHERE id = ${policy}
              AND organisation_id = ${current.organisationId} AND deleted_at IS NULL
          `.pipe(
            Rows.count,
            Effect.filterOrFail(
              (count) => count > 0,
              () => NotFound.make({ resource: policy }),
            ),
          );
        }
        return yield* bumpVolume(
          current,
          sql`backup_policy_id = ${policy}, backups_not_needed = ${skipped === null ? 0 : 1},
            backups_elsewhere = ${skipped === "elsewhere" ? 1 : 0},
            backup_managed_files = ${include ? 1 : 0}`,
        );
      }),
      { additionalChecks },
    );
  });

  const acceptFiles = (
    principal: Principal,
    volume: Ids.VolumeId,
    revision: number,
    wake: (id: Ids.UnitId) => Effect.Effect<void>,
  ) =>
    authorizer.run(
      principal,
      "volume.restore",
      { volume },
      Effect.fn("Volumes.acceptFiles")(function* (proof) {
        const current = yield* fetchCurrent(volume, revision);
        yield* requireIdle(volume);
        if (current.incomplete === undefined) return { result: current };
        const { result, events } = yield* clearWrite(current);
        const history = yield* fileHistory({
          scope: Access.projectScope(current.projectId),
          actor: actorKey(proof.actor),
          verb: "volume.acceptFiles",
          detail: { volume },
          at: yield* Clock.currentTimeMillis,
        });
        return {
          result,
          events: [...events, history],
          hotUpdates: current.mounters.filter((m) => m.wantsRun).map((m) => wake(m.unitId)),
        };
      }),
    );

  const engineVolumeOf = (
    volume: Ids.VolumeId,
    { preparation }: NonNullable<VolumeRecord["allocation"]>,
  ) => preparation.engineVolume ?? objectName(engine.installation, volume);

  const refuseLiveMounters = Effect.fn("Volumes.refuseLiveMounters")(function* (
    volumeId: Ids.VolumeId,
  ) {
    const allocation = yield* readDb.read(activeAllocation(volumeId));
    if (allocation === null) return;
    const engineVolume = engineVolumeOf(volumeId, allocation);
    const target = { volumeId, engineVolume, directory: allocation.directory };
    const recorded = yield* readDb.read(AppliedContainers.all);
    const mounters = yield* QuietVolume.liveMounters(engine, [target], recorded).pipe(
      Effect.catchTags({ ConfigError: Effect.die }),
    );
    if (mounters.length === 0) return;
    const units = Arr.flatMap(mounters, ({ unit }) => (unit === null ? [] : [unit]));
    if (units.length > 0) {
      const servers = yield* readDb.read(
        ReadSql.use((sql) =>
          sql`SELECT name FROM unit WHERE ${sql.in("id", units)}`.pipe(Rows.all(NameRow)),
        ),
      );
      const names = servers.map(({ name }) => name).join(", ");
      return yield* inUse(
        servers.length === 1
          ? `${names} still uses this volume. Restart it, then delete the volume.`
          : `${names} still use this volume. Restart them, then delete the volume.`,
      );
    }
    const names = mounters.map((mounter) => mounter.name).join(", ");
    const removal = ByHand.removal(mounters.map((mounter) => mounter.containerId));
    return yield* inUse(
      `Container ${names} has this volume mounted. Remove it, then delete the volume: ${removal}`,
    );
  });

  /** Removes what a deleted volume left. The allocation goes last, so a failure is tried again. */
  const finishDelete = Effect.fn("Volumes.finishDelete")(
    function* (volume: Ids.VolumeId) {
      const allocation = yield* readDb.read(activeAllocation(volume));
      if (allocation === null) return true;
      yield* engine
        .removeVolume(engineVolumeOf(volume, allocation))
        .pipe(Effect.catchTags({ EngineNotFound: () => Effect.void }));
      yield* host.removeTree(allocation.directory);
      yield* host.invalidateDiskUsageCache(allocation.directory);
      const now = yield* Clock.currentTimeMillis;
      yield* commits.commit(
        WriteSql.use((sql) =>
          Effect.as(
            sql`UPDATE volume_allocation SET released_at = ${now} WHERE id = ${allocation.id}`,
            { result: undefined },
          ),
        ),
      );
      return true;
    },
    Effect.catch((error) =>
      Effect.as(
        Effect.logWarning("a deleted volume's data stays until the next sweep", error),
        false,
      ),
    ),
  );

  /** Deletes a volume nothing uses, and answers the backups its caller has to purge. */
  const remove = Effect.fn("Volumes.delete")(function* (
    principal: Principal,
    volume: Ids.VolumeId,
    input: { readonly deleteBackups: boolean },
  ) {
    // Decided first, so nobody without the right learns which containers mount the volume.
    yield* authorizer.admits(principal, [{ action: "volume.delete", targets: { volume } }]);
    yield* refuseLiveMounters(volume);
    const claimed = yield* authorizer.run(
      principal,
      "volume.delete",
      { volume },
      Effect.fn("Volumes.deleteBody")(function* () {
        const sql = yield* WriteSql;
        const current = yield* fetchVolume(volume);
        const now = yield* Clock.currentTimeMillis;
        const claims = yield* claimForDelete(current, input.deleteBackups, now);
        const [, alerts] = yield* EndedAlerts.during(sql`
          UPDATE volume SET deleted_at = ${now}, updated_at = ${now} WHERE id = ${volume}
        `);
        const scope = Access.projectScope(current.projectId);
        const deleted = resourceDeleted({ scope, resourceId: volume, now });
        return { result: claims.ids, events: [...claims.events, ...alerts, deleted] };
      }),
    );
    yield* finishDelete(volume);
    return claimed;
  });

  /** Tries again to remove what deleted volumes left. One that fails does not keep the others. */
  const finishDeletes = Effect.gen(function* () {
    const pending = yield* readDb.read(
      ReadSql.use((sql) =>
        sql`
          SELECT v.id FROM volume v JOIN volume_allocation a ON a.volume_id = v.id
          WHERE v.deleted_at IS NOT NULL AND a.released_at IS NULL ORDER BY v.id
        `.pipe(Rows.all(VolumeIdRow)),
      ),
    );
    const ids = pending.map(({ id }) => id);
    return yield* Effect.filter(ids, finishDelete, { concurrency: 1 });
  });

  return {
    ...quotas,
    list,
    get,
    create,
    updateCap,
    acceptFiles,
    setBackupPolicy,
    delete: remove,
    finishDeletes,
    /** The size of each volume when `measureUsage` last counted all of it. */
    lastSizes: Effect.sync(() => new Map(sizes)),
    measureUsage,
    measureAll,
    listOf,
    measureArchive,
    overCapVolumes,
  };
});

export class Volumes extends Context.Service<Volumes>()("alloco/storage/Volumes", { make }) {}

export const layer = (options?: Options) => Layer.effect(Volumes, Volumes.make(options));
