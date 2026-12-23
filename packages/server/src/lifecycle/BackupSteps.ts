/**
 * The journaled steps of Backup and Restore.
 *
 * Backup:
 * - `copy` records each writer's state, quiesces it (games stop, apps pause), runs a contained
 *   read-only copy into a scratch directory outside every quota, then restores each writer to its
 *   recorded state, even if the copy fails. The recorded states survive restarts, and the
 *   runner's cleanup restores writers from them. A standalone backup then releases its locks.
 *   Where the filesystem can clone files (XFS or btrfs reflinks), the copy is a snapshot: every
 *   file cloned into scratch, which takes about as long as listing the volume, so writers stay
 *   quiet for that only. Elsewhere it is the archive itself, written while they stay quiet.
 * - `store` archives the snapshot if `copy` took one, uploads the archive and verifies what the
 *   destination keeps, records the backup, and prunes the policy's scheduled backups. A bucket
 *   gets the archive while it is still being written, but no object before all of it is: the
 *   upload ends only after the archive does, and either failing stops the other.
 * Neither step changes data in place, so a failure in either ends the operation `failed` on its
 * own. A failed prune is retried on the next pass.
 *
 * Deleting a backup claims it first (`deleting`), then removes the archive, then deletes the
 * record. A lost reply leaves a claim for the next sweep to finish, never a `done` record without
 * an archive. A backup that an unfinished restore reads cannot be claimed (`backups_pinned`).
 *
 * Every write outside a quota reserves disk room first (`storage/DiskRoom.ts`) and holds the
 * reservation while it runs: `copy` reserves zstd's bound of its tar's maximum size
 * (`Volumes.measureArchive`) in scratch, `store` reserves as much again plus the most the snapshot
 * can hold while it archives it (a clone costs nothing until the volume's writers change what it
 * shares, at most every block the volume took, or its tar's size if larger), then the archive
 * size in the node's backup directory, and a
 * restore's fetch reserves the archive size in scratch. A write that does not fit is refused
 * before any byte is written, and no write exceeds its reservation. A copy takes a snapshot only
 * if `store` will fit it, so a disk that fits the archive alone still gets a backup.
 *
 * Restore:
 * - `check` fetches and verifies the archive into scratch, and checks all of it against the volume
 *   with a worker that mounts nothing else, before anything stops.
 * - `stop` stops every mounter (writable or read-only) without changing its wanted state.
 * - A safety backup (`copy` + `store`, kind `safety`) follows.
 * - `replace` replaces the volume's contents in place from the checked archive, keeping its
 *   allocation.
 * - `start` restores each mounter to how it was (running or paused), unless asked to leave them
 *   stopped.
 * A restore that ends before `replace` starts writing changed nothing: it fails, and every step's
 * cleanup restores the mounters. A restore that ends after that leaves them stopped and its safety
 * backup pinned, for a person to decide.
 *
 * A volume export is a backup of kind `export`: managed files left out, kept on this node for its
 * download until it expires. An import restores an `uploaded` backup.
 */
import { Access, FileMode, type Events, Ids } from "@alloco/contract";
import { OperationSteps, Retention } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { type SqlError, SqlClient } from "effect/sql";
import * as Stream from "effect/Stream";

import { BackupStore } from "#backup-store/BackupStore.ts";
import { type Destination, digester } from "#backup-store/Destination.ts";
import * as Prune from "#backup-store/Prune.ts";
import type { VolumeLost } from "#engine/VolumePresence.ts";
import { Host } from "#host/Host.ts";
import {
  containerGid,
  containerUid,
  HOST_ROOT_GID,
  HOST_ROOT_UID,
  remapGid,
  remapUid,
} from "#host/Ownership.ts";
import * as Alerts from "#ops/Alerts.ts";
import { StepFailed, StepRefused } from "#ops/Errors.ts";
import * as Journal from "#ops/Journal.ts";
import * as Locks from "#ops/Locks.ts";
import * as Steps from "#ops/Steps.ts";
import {
  BackupKind,
  BackupState,
  backupChanged,
  claimDeletion,
  forgetBackup,
  pinBeforeRestore,
  restoringFrom,
  takeCaptureSeq,
  unpinAfterRestore,
  unpinUnchanged,
} from "#storage/BackupRecords.ts";
import * as DiskRoom from "#storage/DiskRoom.ts";
import { archiveOf } from "#storage/ManagedFiles.ts";
import * as QuietVolume from "#storage/QuietVolume.ts";
import { ownershipIn } from "#storage/VolumeOwnership.ts";
import {
  DEFAULT_VOLUMES_DIR,
  affectedMountersOf,
  fetchVolume,
  DEFAULT_BLOCK_BYTES,
  emptyRoomOf,
  remapOffsetOf,
  type VolumeOwner,
  type VolumeRecord,
  writersOf,
} from "#storage/VolumeRows.ts";
import { Volumes } from "#storage/Volumes.ts";
import { VolumeWrites } from "#storage/VolumeWrites.ts";
import type { CommitFailure } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import * as AllocoWorker from "#worker/AllocoWorker.ts";
import { zstdBound } from "#worker/contained/Codecs.ts";
import type { CheckJob, RestoreJob } from "#worker/contained/Jobs.ts";
import { SCRATCH } from "#worker/contained/Leftovers.ts";
import type { WorkerDiskCapReached, WorkerFailed } from "#worker/Errors.ts";

import { fetchPolicy } from "./BackupPolicies.ts";
import { DEFAULT_BACKUPS_DIR, resolver, StoredDestination } from "./BackupTargets.ts";
import { holdsInstallerScratch } from "./RecipeRevisions.ts";
import { UnitReconciler } from "./UnitReconciler.ts";
import * as VolumeMounters from "./VolumeMounters.ts";

/**
 * Mode of the root-owned scratch root: others may traverse to their own directory but not list it.
 */
const SCRATCH_ROOT = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { x: true },
  other: { x: true },
});
const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });
const READ_ONLY = FileMode.of({ owner: { r: true } });

export const STEPS = OperationSteps.BACKUP;

/** Where backups and restores stage archives: next to the volumes, outside every quota. */
export const scratchRootOf = (volumesDir: string | undefined) =>
  `${volumesDir ?? DEFAULT_VOLUMES_DIR}/.scratch`;

/** A backup archive: the volume's tar, compressed with zstd. Older backups are plain `.tar`. */
const ARCHIVE = "archive.tar.zst";

/** Where a copy's snapshot waits in its scratch directory for `store` to archive it. */
const SNAPSHOT = "snapshot";

const EXPORT_KEPT_MS = Retention.EXPORT_KEPT_HOURS * 60 * 60 * 1000;

/**
 * Snapshots packed at once on the node. Their servers run meanwhile and want the same CPUs, and a
 * schedule may make many volumes due together.
 */
export const PACKS_AT_ONCE = 2;

/** Where a restore keeps the archive it fetched: either kind, the restore worker tells them apart. */
const RESTORE_ARCHIVE = "restore.archive";

/**
 * The disk reservations for one backup whose tar takes at most `tarBytes` outside every quota:
 * zstd's bound of it for the copy in scratch, plus as much in the node's backup directory if the
 * destination is local.
 */
export const backupClaims = (
  scratchRoot: string,
  backupsDir: string,
  destination: StoredDestination,
  tarBytes: number,
): ReadonlyArray<DiskRoom.Claim> => {
  const bytes = zstdBound(tarBytes);
  return [
    { path: scratchRoot, bytes },
    ...(destination.kind === "local" ? [{ path: backupsDir, bytes }] : []),
  ];
};

/**
 * A refusal for lack of disk space: nothing was written, and retries fail until space is freed.
 * Whoever reads the operation reads it, so it says nothing of the host's disk.
 */
const noRoom = (refusal: DiskRoom.NoDiskRoom) =>
  Effect.fail(StepRefused.make({ reason: refusal.general }));

const CopyInput = Schema.Struct({
  volumeId: Ids.VolumeId,
  backupId: Ids.BackupId,
  kind: BackupKind,
  workerImage: Schema.String,
  /**
   * A restore's safety copy stops readers too, and leaves every mounter stopped for `replace`.
   * `false` for a recipe run's safety copy, which quiesces only the writers it locked. Absent: a
   * restore's, for kind `safety`.
   */
  stopsReaders: Schema.optionalKey(Schema.Boolean),
});
const StoreInput = Schema.Struct({
  volumeId: Ids.VolumeId,
  backupId: Ids.BackupId,
  kind: BackupKind,
  policyId: Schema.NullOr(Ids.BackupPolicyId),
  destination: StoredDestination,
});
const VolumeInput = Schema.Struct({ volumeId: Ids.VolumeId });
const ReplaceInput = Schema.Struct({
  volumeId: Ids.VolumeId,
  backupId: Ids.BackupId,
  workerImage: Schema.String,
});
const StartInput = Schema.Struct({ volumeId: Ids.VolumeId, keepStopped: Schema.Boolean });

/** One copy of a volume into `scratchRoot/directory`, leaving out what `archiveOf(use)` says. */
interface CopyJob {
  readonly directory: string;
  readonly what: string;
  readonly workerImage: string;
  readonly use: "backup" | "restore";
  /** A safety copy, before a restore or a recipe run. */
  readonly safety: boolean;
  /** A restore's safety copy: every mounter, readers too, stops and stays stopped. */
  readonly stopsReaders: boolean;
}

/**
 * The volume as `copy` found it: everything `store` needs. A standalone backup releases the
 * volume after copying, so the volume may be deleted before the archive is uploaded.
 */
const CopySource = Schema.Struct({
  id: Ids.VolumeId,
  name: Schema.String,
  projectId: Ids.ProjectId,
  organisationId: Ids.OrgId,
  /** Whether the copy includes the volume's managed files; the backup record keeps this. */
  managedFiles: Schema.Boolean,
  /** The backup's place among copies, and when its copy was taken: the record keeps both. */
  seq: Schema.Int,
  capturedAt: Schema.Int,
  /**
   * A snapshot `store` archives first: the tar size `copy` measured, the most disk the snapshot
   * can hold, and its worker.
   */
  snapshot: Schema.optionalKey(
    Schema.Struct({ tarBytes: Schema.Int, heldBytes: Schema.Int, workerImage: Schema.String }),
  ),
});
type CopySource = typeof CopySource.Type;
/** The tar size `copy` measured and whether it snapshots: a resumed copy keeps both. */
const Measured = Schema.Struct({
  tarBytes: Schema.Int,
  /** The most disk a snapshot can hold, `null` when the copy archives directly. */
  heldBytes: Schema.NullOr(Schema.Int),
});
type Measured = typeof Measured.Type;
const CopyState = Schema.Union([
  Schema.Struct({ phase: Schema.Literal("measured"), measured: Measured }),
  Schema.Struct({ phase: Schema.Literal("copied"), source: CopySource }),
]);
/** A packed snapshot is gone from scratch: a resumed or retried `store` only uploads. */
const StoreState = Schema.Struct({ phase: Schema.Literal("packed") });
/** Each mounter a restore stopped and its prior state, to restore afterwards. */
const StopState = Schema.Struct({
  mounters: Schema.Array(
    Schema.Struct({ unit: Ids.UnitId, state: Schema.Literals(["running", "paused"]) }),
  ),
});
type Mounter = (typeof StopState.Type)["mounters"][number];
/**
 * How far a restore's `replace` got: `fetched` (archive staged), `writing` (committed with the
 * safety-backup pin before the worker starts, by the step's first attempt to), `replaced`
 * (volume replaced).
 */
const ReplaceState = Schema.Union([
  Schema.Struct({ phase: Schema.Literals(["fetched", "replaced"]) }),
  Schema.Struct({ phase: Schema.Literal("writing"), attempt: Schema.Int }),
]);
const CheckState = Schema.Struct({ phase: Schema.Literal("checked") });
const decodeScratchInput = Schema.decodeUnknownEffect(Schema.Struct({ backupId: Ids.BackupId }));
const decodeCopyInput = Schema.decodeUnknownOption(CopyInput);
const SizeRow = Schema.Struct({ size_bytes: Schema.NullOr(Schema.Int) });
const FailedVolumeRow = Schema.Struct({ name: Schema.String, project_id: Ids.ProjectId });

/**
 * A standalone backup that ended `failed`, in whichever step, raises its volume's
 * `backup_failed` alert, scheduled or asked for: the alert is about the volume, for everyone who
 * reads its project, and outlives any server that mounts it. A restore's safety copy does not: the
 * restore's own operation says it failed. Nor does an export, which is a copy for download, not a
 * backup of record.
 */
const backupFailed = Effect.fn("BackupSteps.backupFailed")(function* (ending: Steps.Ending) {
  const input = decodeCopyInput(ending.input);
  if (Option.isNone(input) || input.value.kind === "safety" || input.value.kind === "export") {
    return [];
  }
  const { volumeId, kind } = input.value;
  const sql = yield* SqlClient.SqlClient;
  const volume = yield* sql`
    SELECT name, project_id FROM volume WHERE id = ${volumeId} AND deleted_at IS NULL
  `.pipe(Rows.oneOption(FailedVolumeRow));
  if (Option.isNone(volume)) return [];
  const { name, project_id: projectId } = volume.value;
  const raised = yield* Alerts.raise({
    kind: "backup_failed",
    severity: "warning",
    scope: Access.projectScope(projectId),
    subject: `volume:${volumeId}`,
    summary: `The backup of ${name} failed.`,
    detail: { volume: name, kind, operation: ending.operationId },
    at: ending.at,
  });
  return [raised];
});
const decodeVolumeInput = Schema.decodeUnknownEffect(VolumeInput);
const decodeStoreInput = Schema.decodeUnknownEffect(StoreInput);

/**
 * The copy job for a volume, excluding the paths `archiveOf` leaves out, and the volume-root
 * scratch of a recipe installer that installs into it.
 *
 * The contained worker's `backup` (`worker/contained/Volume.ts`) walks the read-only mounted
 * volume and writes a tar with numeric owners. It runs as root with only `DAC_READ_SEARCH`, so it
 * can read a `0700` entry owned by another uid (or left to root by a failed shared restore). The
 * safety backup before a restore therefore never depends on what the volume's servers or a
 * half-done restore did to file modes.
 */
const copyJob = (
  exclude: ReadonlyArray<string>,
  scratch: boolean,
  maxBytes: number,
  snapshot: boolean,
) =>
  AllocoWorker.commandOf("backup", {
    volume: "/v",
    archive: `/out/${ARCHIVE}`,
    exclude,
    leaveOut: scratch ? [SCRATCH] : [],
    maxBytes,
    snapshot: snapshot ? `/out/${SNAPSHOT}` : null,
  });

/** The disk a snapshot needs while `store` archives it: see the header. */
const packedBytes = (tarBytes: number, heldBytes: number) => zstdBound(tarBytes) + heldBytes;

/**
 * Maps a stopped archive job's worker result to a step error. A refused backup changed nothing
 * and a retry on the same volume cannot succeed, so it fails the operation outright: a person
 * fixes the volume and backs it up again, with no lock held meanwhile.
 */
const archiveFailure = (
  failure: WorkerOutcome,
  what: string,
  job: "backup" | "restore",
): WorkerOutcome | StepFailed | StepRefused => {
  const result = AllocoWorker.resultOf(failure.logs);
  if (Option.isNone(result) || result.value.status === "ok") return failure;
  const said = result.value.detail ?? result.value.status;
  const tail =
    result.value.mutated === true
      ? ". The volume was partially overwritten. Restore the retained safety backup."
      : "";
  if (result.value.status === "disk_full") {
    const lead =
      job === "backup" ? `${what} ran out of scratch space` : `${what} does not fit the volume`;
    return StepFailed.make({ reason: `${lead}: ${said}${tail}` });
  }
  if (result.value.status === "refused" && job === "backup") {
    return StepRefused.make({ reason: `${what} was refused: ${said}` });
  }
  const verb = result.value.status === "refused" ? "was refused" : "failed";
  return StepFailed.make({ reason: `${what} ${verb}: ${said}${tail}` });
};

type WorkerOutcome = WorkerFailed | WorkerDiskCapReached;

/**
 * Whether the restore worker reported leaving the volume as it was. A worker that said nothing
 * (killed, timed out, no `mutated`) may have changed anything.
 */
const changedNothing = (failure: WorkerOutcome) =>
  Option.exists(AllocoWorker.resultOf(failure.logs), (result) => result.mutated === false);

/**
 * A restore failure that changed nothing: it ends the operation, whose cleanup restores the
 * servers.
 */
const unchanged = (error: { readonly message: string }) =>
  Effect.fail(
    StepRefused.make({
      reason: error.message.endsWith(".")
        ? `${error.message} Nothing was changed.`
        : `${error.message}; nothing was changed`,
    }),
  );

/**
 * A lost engine volume cannot be backed up or restored into: nothing changed, and retries cannot
 * succeed.
 */
const refuseLost = (lost: VolumeLost) => Effect.fail(StepRefused.make({ reason: lost.message }));

/**
 * Where a new backup goes; its row keeps the key. The random part keeps it apart from a key that
 * another node sharing the bucket, or this one before a rollback, made for the same IDs.
 */
const objectKeyOf = (volume: Ids.VolumeId, backup: Ids.BackupId) =>
  Effect.map(Ids.nonce, (nonce) => `${volume}/${backup}.${nonce}.tar.zst`);

export const BackupRow = Schema.Struct({
  id: Ids.BackupId,
  project_id: Ids.ProjectId,
  kind: BackupKind,
  state: BackupState,
  object_key: Schema.String,
  destination_json: Schema.fromJsonString(StoredDestination),
  size_bytes: Schema.NullOr(Schema.Int),
  sha256: Schema.NullOr(Schema.String),
  seq: Schema.Int,
  created_at: Schema.Int,
});
type BackupRow = typeof BackupRow.Type;
const BACKUP_COLUMNS = `id, project_id, kind, state, object_key, destination_json, size_bytes, sha256,
  seq, created_at`;
const encodeDestination = Schema.encodeEffect(Schema.fromJsonString(StoredDestination));

const readBackup = (id: Ids.BackupId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`SELECT ${sql.literal(BACKUP_COLUMNS)} FROM backup WHERE id = ${id}`.pipe(
      Rows.oneOption(BackupRow),
    ),
  );

/**
 * The backups of one volume under one policy, as candidates for pruning. Backups read by an
 * unfinished restore are excluded, so they are kept in addition to what the policy keeps.
 */
const backupsOfPolicy = (volume: Ids.VolumeId, policy: Ids.BackupPolicyId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
    SELECT ${sql.literal(BACKUP_COLUMNS)} FROM backup
    WHERE backup_policy_id = ${policy} AND volume_id = ${volume}
      AND NOT ${restoringFrom(sql, sql`backup.id`)}
  `.pipe(Rows.all(BackupRow)),
  );

/** A commit function: the coordinator's or a step's. Either works for a deletion. */
type Commit = <A>(
  body: Effect.Effect<
    { readonly result: A; readonly events?: ReadonlyArray<Events.EventDraft> | undefined },
    SqlError.SqlError,
    SqlClient.SqlClient
  >,
) => Effect.Effect<A, CommitFailure>;

/**
 * Deletes one backup: claim, remove the archive, delete the record, each committed with `commit`.
 * Returns `false` if a restore reads it or it is still being created. A failure after the claim
 * leaves it `deleting` for the next sweep (removing an already-missing archive succeeds).
 */
export const deleter = Effect.gen(function* () {
  const store = yield* BackupStore;
  const resolve = yield* resolver;
  /** Finishes a claimed deletion: removes the archive, then the record. */
  const finish = Effect.fn("BackupSteps.finishDelete")(function* (
    commit: Commit,
    row: DeletedRow,
    org: Ids.OrgId,
    backupsDir: string,
  ) {
    const destination = yield* resolve(row.destination_json, org, backupsDir);
    yield* store.remove(destination, row.object_key);
    yield* commit(Effect.flatMap(Clock.currentTimeMillis, (now) => forgetBackup(row, now)));
  });
  const remove = Effect.fn("BackupSteps.delete")(function* (
    commit: Commit,
    row: DeletedRow,
    org: Ids.OrgId,
    backupsDir: string,
  ) {
    const claimed = yield* commit(
      Effect.flatMap(Clock.currentTimeMillis, (now) => claimDeletion(row, now)),
    );
    if (!claimed) return false;
    yield* finish(commit, row, org, backupsDir);
    return true;
  });
  return { remove, finish };
});

type DeletedRow = Pick<BackupRow, "id" | "project_id" | "object_key" | "destination_json">;

interface Shape {
  readonly steps: Readonly<Record<string, Steps.StepHandler>>;
}

export class BackupSteps extends Context.Service<BackupSteps, Shape>()(
  "alloco/lifecycle/BackupSteps",
) {}

export interface Options {
  readonly volumesDir?: string;
  readonly backupsDir?: string;
  readonly usernsRemapOffset?: number;
}

const make = Effect.fn("BackupSteps.make")(function* (options: Options = {}) {
  const readDb = yield* ReadDb;
  const host = yield* Host;
  const reconciler = yield* UnitReconciler;
  const store = yield* BackupStore;
  const writes = yield* VolumeWrites;
  const resolve = yield* resolver;
  const { remove: deleteBackup } = yield* deleter;
  const writers = yield* VolumeMounters.make;
  const { resumeAll } = writers;
  const offset = yield* remapOffsetOf(options.usernsRemapOffset);
  const backupsDir = options.backupsDir ?? DEFAULT_BACKUPS_DIR;
  const room = yield* DiskRoom.DiskRoom;
  const packs = yield* Semaphore.make(PACKS_AT_ONCE);
  const volumes = yield* Volumes;
  const scratchRoot = scratchRootOf(options.volumesDir);
  const scratch: Destination = { kind: "local", root: scratchRoot };

  /** Removes scratch on abandon (after the runner stopped the worker); a retry still needs it. */
  const discardAbandonedScratch = Effect.fn("BackupSteps.discardAbandonedScratch")(function* (
    context: Steps.CleanupContext,
  ) {
    if (context.reason !== "abandon") return;
    if (context.tag === STEPS.check || context.tag === STEPS.replace) {
      yield* host.removeTree(`${scratchRoot}/${context.operationId}`);
      return;
    }
    const input = yield* decodeScratchInput(context.input).pipe(
      Effect.mapError((error) =>
        StepFailed.make({ reason: `invalid scratch cleanup input: ${error.message}` }),
      ),
    );
    yield* host.removeTree(`${scratchRoot}/${input.backupId}`);
  });

  const prepared = Effect.fn("BackupSteps.prepared")(function* (volumeId: Ids.VolumeId) {
    const volume = yield* readDb.read(fetchVolume(volumeId));
    const allocation = volume.allocation;
    const engineVolume = allocation?.preparation.engineVolume;
    if (allocation === null || engineVolume === undefined || volume.owner === null) {
      return yield* StepFailed.make({ reason: `volume ${volumeId} is not prepared` });
    }
    const target: QuietVolume.Target = {
      volumeId: volume.id,
      engineVolume,
      directory: allocation.directory,
    };
    return { volume, owner: volume.owner, allocation, engineVolume, target };
  });

  const unitsOf = (rows: ReadonlyArray<{ readonly unitId: Ids.UnitId }>) =>
    Arr.dedupe(Arr.map(rows, (row) => row.unitId));

  /**
   * The most disk a snapshot of the volume can hold, or `null` where scratch cannot also fit its
   * archive beside it. Writers that rewrite the volume while `store` packs leave the snapshot every
   * block it shared, which can exceed the tar's size where small files fill whole blocks.
   */
  const snapshotHeld = Effect.fn("BackupSteps.snapshotHeld")(function* (
    volumeId: Ids.VolumeId,
    tarBytes: number,
    what: string,
  ) {
    const usage = yield* volumes
      .measureUsage(volumeId)
      .pipe(
        Effect.mapError((error) =>
          StepFailed.make({ reason: `Could not measure the volume's usage: ${error.message}` }),
        ),
      );
    const heldBytes = Math.max(tarBytes, usage.bytesUsed);
    return yield* room
      .check(what, [{ path: scratchRoot, bytes: packedBytes(tarBytes, heldBytes) }])
      .pipe(Effect.as(heldBytes), Effect.catchTags({ NoDiskRoom: () => Effect.succeed(null) }));
  });

  /**
   * Measures the copy and decides on a snapshot once, before its worker runs: a resumed copy may
   * find a worker that already exited, and a volume its writers changed since.
   */
  const measure = Effect.fn("BackupSteps.measure")(function* (
    copy: CopyJob,
    volume: VolumeRecord,
    checkpoint: Steps.Checkpoint<typeof CopyState.Type>,
  ) {
    // Reserve the most the copy can write; it never exceeds its reservation, so other
    // reservations can rely on the rest.
    const tarBytes = yield* volumes.measureArchive(volume.id).pipe(
      Effect.catchTags({
        VolumeUnmeasurable: (refusal) => Effect.fail(StepRefused.make({ reason: refusal.message })),
      }),
      Effect.mapError((error) =>
        error._tag === "StepRefused"
          ? error
          : StepFailed.make({ reason: `Could not measure the volume's size: ${error.message}` }),
      ),
    );
    // A snapshot only where it spares writers a wait (a restore's mounters stay stopped anyway) and
    // `store` can archive it: what it needs then is more than this copy's.
    const heldBytes = copy.safety ? null : yield* snapshotHeld(volume.id, tarBytes, copy.what);
    const measured: Measured = { tarBytes, heldBytes };
    yield* checkpoint.write({ phase: "measured", measured });
    return measured;
  });

  const runCopy = Effect.fn("BackupSteps.runCopy")(function* (
    context: Steps.StepContext,
    copy: CopyJob,
    volume: VolumeRecord,
    engineVolume: string,
    checkpoint: Steps.Checkpoint<typeof CopyState.Type>,
  ) {
    const directory = `${scratchRoot}/${copy.directory}`;
    yield* host.ensureVolumeDir(scratchRoot, {
      uid: HOST_ROOT_UID,
      gid: HOST_ROOT_GID,
      mode: SCRATCH_ROOT,
    });
    yield* host.ensureVolumeDir(directory, {
      uid: remapUid(containerUid(0), offset),
      gid: remapGid(containerGid(0), offset),
      mode: PRIVATE_DIRECTORY,
    });
    const [{ exclude, managedFiles }, scratch] = yield* readDb.read(
      Effect.all([archiveOf(volume.id, copy.use), holdsInstallerScratch(volume.id)], {
        concurrency: 1,
      }),
    );
    const saved = yield* checkpoint.read;
    const { tarBytes, heldBytes } =
      Option.isSome(saved) && saved.value.phase === "measured"
        ? saved.value.measured
        : yield* measure(copy, volume, checkpoint);
    const claim = zstdBound(tarBytes);
    yield* room
      .admit(copy.what, [{ path: scratchRoot, bytes: claim }])
      .pipe(Effect.catchTags({ NoDiskRoom: noRoom }));
    const ran = yield* writes.exclusive(
      volume.id,
      context
        .runWorker({
          kind: "backup-copy",
          image: copy.workerImage,
          entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
          command: copyJob(exclude, scratch, claim, heldBytes !== null),
          mounts: [
            { type: "volume", name: engineVolume, target: "/v", readOnly: true },
            { type: "folder", source: directory, target: "/out" },
          ],
          limits: AllocoWorker.COPY_LIMITS,
          volume: volume.id,
        })
        .pipe(
          Effect.catchTags({
            WorkerFailed: (failed) =>
              Effect.fail(archiveFailure(failed, "the volume's backup", "backup")),
            WorkerDiskCapReached: (full) =>
              Effect.fail(archiveFailure(full, "the volume's backup", "backup")),
          }),
        ),
    );
    const snapshotted = Option.exists(
      AllocoWorker.resultOf(ran.logs),
      (result) => result.snapshotted === true,
    );
    const snapshot =
      snapshotted && heldBytes !== null ? Option.some({ tarBytes, heldBytes }) : Option.none();
    return { managedFiles, snapshot };
  }, Effect.scoped);

  /**
   * Copies the volume with its mounters quiet. A restore's safety copy stops every mounter and
   * leaves them stopped for `replace`; any other copy quiesces only writers (readers keep running)
   * and restores each one however the copy ends.
   */
  const quietCopy = Effect.fn("BackupSteps.quietCopy")(function* (
    context: Steps.StepContext,
    volumeId: Ids.VolumeId,
    reason: string,
    copy: CopyJob,
    checkpoint: Steps.Checkpoint<typeof CopyState.Type>,
  ) {
    const { volume, engineVolume, target } = yield* prepared(volumeId);
    const mounters = yield* readDb.read(
      copy.stopsReaders ? affectedMountersOf(volume.id) : writersOf(volume.id),
    );
    const copied = yield* Effect.exit(
      writers
        .whileQuiet(
          context,
          [target],
          {
            allowed: unitsOf(mounters),
            how: copy.stopsReaders ? "restore" : "backup",
            reason,
            record: !copy.stopsReaders,
          },
          runCopy(context, copy, volume, engineVolume, checkpoint),
        )
        .pipe(Effect.catchTags({ VolumeLost: refuseLost })),
    );
    const recorded = yield* VolumeMounters.recordedOn(readDb, context);
    yield* resumeAll(context.operationId, recorded);
    if (recorded.length > 0) yield* context.recordWriterStates([]);
    const { managedFiles, snapshot } = yield* copied;
    return { volume, managedFiles, snapshot };
  });

  /**
   * After copying, a standalone backup no longer needs its volume or writers, so it releases its
   * locks in the same commit as the checkpoint; a slow or failing upload never blocks a server's
   * power actions. A restore's safety backup keeps its locks, with mounters stopped for `replace`.
   */
  const runCopyStep = Effect.fn("BackupSteps.copy")(function* (
    context: Steps.StepContext,
    input: typeof CopyInput.Type,
    checkpoint: Steps.Checkpoint<typeof CopyState.Type>,
  ) {
    const saved = yield* checkpoint.read;
    if (Option.isSome(saved) && saved.value.phase === "copied") return;
    const safety = input.kind === "safety";
    const restore = safety && input.stopsReaders !== false;
    const exported = input.kind === "export";
    const { volume, managedFiles, snapshot } = yield* quietCopy(
      context,
      input.volumeId,
      restore
        ? "Stopped for a restore."
        : exported
          ? "Stopped for an export."
          : "Stopped for a backup.",
      {
        directory: input.backupId,
        what: restore
          ? "the safety backup before this restore"
          : safety
            ? "the safety backup before this recipe run"
            : exported
              ? "this export"
              : "this backup",
        workerImage: input.workerImage,
        // An export leaves managed files out, as a restore would write them again.
        use: exported ? "restore" : "backup",
        safety,
        stopsReaders: restore,
      },
      checkpoint,
    );
    const release =
      input.kind === "safety" ? Effect.void : Locks.releaseForOperation(context.operationId);
    // The copy takes its place in the order here, with the locks it lets go: a slow upload after
    // it can never land as newer than a copy taken since.
    yield* checkpoint.commit(
      Effect.gen(function* () {
        const seq = yield* takeCaptureSeq;
        const capturedAt = yield* Clock.currentTimeMillis;
        yield* release;
        const source: CopySource = {
          id: volume.id,
          name: volume.name,
          projectId: volume.projectId,
          organisationId: volume.organisationId,
          managedFiles,
          seq,
          capturedAt,
          ...Option.match(snapshot, {
            onNone: () => ({}),
            onSome: (taken) => ({ snapshot: { ...taken, workerImage: input.workerImage } }),
          }),
        };
        return { result: undefined, checkpoint: { phase: "copied" as const, source } };
      }),
    );
  });

  const copy = Steps.define(CopyInput, {
    state: CopyState,
    run: (context, input, checkpoint) => runCopyStep(context, input, checkpoint),
    failed: backupFailed,
    cleanup: (context) =>
      resumeAll(context.operationId, context.writers).pipe(
        Effect.andThen(discardAbandonedScratch(context)),
        Effect.andThen(putBackUnreplaced(context)),
      ),
  });

  const insertRunning = Effect.fn("BackupSteps.insertRunning")(function* (
    context: Steps.StepContext,
    input: typeof StoreInput.Type,
    volume: CopySource,
    key: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const destination = yield* Effect.orDie(encodeDestination(input.destination));
    const expiresAt = input.kind === "export" ? volume.capturedAt + EXPORT_KEPT_MS : null;
    yield* context.commitStepData(
      SqlClient.SqlClient.use((sql) =>
        Effect.andThen(
          sql`
          INSERT INTO backup
            (id, project_id, backup_policy_id, volume_id, volume_name, destination_json,
              kind, format, object_key, state, managed_files, seq, created_at, expires_at)
          VALUES (${input.backupId}, ${volume.projectId}, ${input.policyId}, ${volume.id},
            ${volume.name}, ${destination}, ${input.kind}, 'tar.zst',
            ${key}, 'running', ${volume.managedFiles ? 1 : 0},
            ${volume.seq}, ${volume.capturedAt}, ${expiresAt})
          ON CONFLICT (id) DO UPDATE SET state = 'running', finished_at = NULL
        `,
          Effect.map(
            backupChanged(volume.projectId, input.backupId, "running", null, now),
            (changed) => ({ result: undefined, events: [changed] }),
          ),
        ),
      ),
    );
  });

  /**
   * Records how the backup ended. A stored one ends the volume's `backup_failed` alert, unless it
   * is an export, which is no backup of record. An export is kept `EXPORT_KEPT_HOURS` from here,
   * and a stored one expires the volume's earlier exports at once: a volume keeps its latest.
   */
  const finish = (
    context: Steps.StepContext,
    volume: CopySource,
    input: typeof StoreInput.Type,
    written: { readonly bytes: number; readonly sha256: string } | null,
  ) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      context.commitStepData(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const backup = input.backupId;
          const subject = `volume:${volume.id}`;
          const exported = input.kind === "export";
          const expiresAt = exported ? now + EXPORT_KEPT_MS : null;
          if (written === null) {
            yield* sql`
              UPDATE backup SET state = 'failed', finished_at = ${now}, expires_at = ${expiresAt}
              WHERE id = ${backup}
            `;
          } else {
            yield* sql`
              UPDATE backup SET state = 'done', size_bytes = ${written.bytes},
                sha256 = ${written.sha256}, finished_at = ${now}, expires_at = ${expiresAt}
              WHERE id = ${backup}
            `;
          }
          if (exported && written !== null) {
            // Exports copied later than this one keep it from being the latest.
            yield* sql`
              UPDATE backup SET expires_at = ${now}
              WHERE volume_id = ${volume.id} AND kind = 'export' AND expires_at > ${now}
                AND (seq < ${volume.seq}
                  OR (id = ${backup} AND EXISTS (
                    SELECT 1 FROM backup later
                    WHERE later.volume_id = ${volume.id} AND later.kind = 'export'
                      AND later.state = 'done' AND later.seq > ${volume.seq})))
            `;
          }
          const alerts =
            written === null || input.kind === "export"
              ? []
              : yield* Alerts.resolve("backup_failed", subject, now);
          return {
            result: undefined,
            events: [
              yield* backupChanged(
                volume.projectId,
                backup,
                written === null ? "failed" : "done",
                written?.bytes ?? null,
                now,
              ),
              ...alerts,
            ],
          };
        }),
      ),
    );

  /**
   * Deletes this volume's scheduled backups that the policy no longer keeps. Backups a restore
   * reads are kept; a failed deletion stays claimed for the next sweep.
   */
  const prune = Effect.fn("BackupSteps.prune")(function* (
    context: Steps.StepContext,
    volume: CopySource,
    policyId: Ids.BackupPolicyId,
  ) {
    const found = yield* readDb.read(
      Effect.all(
        [fetchPolicy(policyId).pipe(Effect.option), backupsOfPolicy(volume.id, policyId)],
        { concurrency: 1 },
      ),
    );
    const [policy, backups] = found;
    if (Option.isNone(policy)) return;
    const candidates = Arr.map(backups, (row): Prune.Candidate => ({
      id: row.id,
      kind: row.kind,
      state: row.state,
      seq: row.seq,
      createdAt: row.created_at,
    }));
    const doomed = new Set(Prune.prunable(candidates, policy.value.tiers));
    for (const row of Arr.filter(backups, (candidate) => doomed.has(candidate.id))) {
      yield* deleteBackup(context.commitStepData, row, volume.organisationId, backupsDir);
    }
  });

  /**
   * Archives the snapshot `copy` took, next to it in scratch, then removes it. Nothing mounts the
   * volume: the worker reads the snapshot alone, so the volume may be gone by now.
   */
  const pack = Effect.fn("BackupSteps.pack")(function* (
    context: Steps.StepContext,
    input: typeof StoreInput.Type,
    snapshot: NonNullable<CopySource["snapshot"]>,
    checkpoint: Steps.Checkpoint<typeof StoreState.Type>,
  ) {
    const packed = yield* checkpoint.read;
    if (Option.isSome(packed)) return;
    const what =
      input.kind === "safety"
        ? "the safety backup before this restore"
        : input.kind === "export"
          ? "this export"
          : "this backup";
    const directory = `${scratchRoot}/${input.backupId}`;
    yield* room
      .admit(what, [
        { path: scratchRoot, bytes: packedBytes(snapshot.tarBytes, snapshot.heldBytes) },
      ])
      .pipe(Effect.catchTags({ NoDiskRoom: noRoom }));
    const failed = (failure: WorkerOutcome) =>
      Effect.fail(archiveFailure(failure, "the volume's backup", "backup"));
    const packing = context
      .runWorker({
        kind: "backup-pack",
        image: snapshot.workerImage,
        entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
        command: AllocoWorker.commandOf("pack", {
          snapshot: `/out/${SNAPSHOT}`,
          archive: `/out/${ARCHIVE}`,
          maxBytes: zstdBound(snapshot.tarBytes),
        }),
        mounts: [{ type: "folder", source: directory, target: "/out" }],
        limits: AllocoWorker.COPY_LIMITS,
      })
      .pipe(Effect.catchTags({ WorkerFailed: failed, WorkerDiskCapReached: failed }));
    yield* packs.withPermits(1)(packing);
    yield* checkpoint.write({ phase: "packed" });
    yield* host.removeTree(`${directory}/${SNAPSHOT}`);
  }, Effect.scoped);

  const upload = Effect.fn("BackupSteps.upload")(function* (
    input: typeof StoreInput.Type,
    volume: CopySource,
    key: string,
    archiveKey: string,
    archive: Stream.Stream<Uint8Array, Stream.Error<ReturnType<typeof store.get>>>,
  ) {
    const destination = yield* resolve(input.destination, volume.organisationId, backupsDir);
    if (input.destination.kind === "local") {
      // Read the size from the scratch store: what the copy left there, or nothing to store.
      const packed = yield* store.head(scratch, archiveKey);
      if (Option.isNone(packed)) {
        return yield* StepFailed.make({
          reason: `Backup ${input.backupId} is missing from storage.`,
        });
      }
      yield* room
        .admit(input.kind === "safety" ? "the safety backup before this restore" : "this backup", [
          { path: backupsDir, bytes: packed.value.bytes },
        ])
        .pipe(Effect.catchTags({ NoDiskRoom: noRoom }));
    }
    const written = yield* store.put(destination, key, archive);
    yield* store.verify(destination, key, written);
    return written;
  }, Effect.scoped);

  /** Packs the snapshot and uploads the archive, at the same time where that is safe. */
  const packAndUpload = Effect.fn("BackupSteps.packAndUpload")(function* (
    context: Steps.StepContext,
    input: typeof StoreInput.Type,
    volume: CopySource,
    key: string,
    checkpoint: Steps.Checkpoint<typeof StoreState.Type>,
  ) {
    const archiveKey = `${input.backupId}/${ARCHIVE}`;
    const whole = upload(input, volume, key, archiveKey, store.get(scratch, archiveKey));
    const { snapshot } = volume;
    if (snapshot === undefined) return yield* whole;
    const packing = pack(context, input, snapshot, checkpoint);
    // The node's own disk reserves room by the archive's final size. A retried step may find an
    // earlier attempt's archive, which its worker will truncate. A restart resumes the same worker.
    if (input.destination.kind === "local" || context.attempt > 1) {
      return yield* Effect.andThen(packing, whole);
    }
    const packed = yield* Deferred.make<void>();
    const archive = store.follow(scratch, archiveKey, Deferred.await(packed));
    const [, written] = yield* Effect.all(
      [
        Effect.tap(packing, () => Deferred.succeed(packed, undefined)),
        upload(input, volume, key, archiveKey, archive),
      ],
      { concurrency: 2 },
    );
    return written;
  });

  const copiedSource = Effect.fn("BackupSteps.copiedSource")(function* (
    context: Steps.StepContext,
    input: typeof StoreInput.Type,
  ) {
    const state = yield* VolumeMounters.earlierState(readDb, CopyState, {
      operationId: context.operationId,
      beforeIdx: context.stepIdx,
      tag: STEPS.copy,
      key: "backupId",
      resource: input.backupId,
    });
    if (Option.isNone(state) || state.value.phase !== "copied") {
      return yield* StepFailed.make({ reason: `backup ${input.backupId} was never copied` });
    }
    return state.value.source;
  });

  const runStore = Effect.fn("BackupSteps.store")(function* (
    context: Steps.StepContext,
    input: typeof StoreInput.Type,
    checkpoint: Steps.Checkpoint<typeof StoreState.Type>,
  ) {
    const existing = yield* readDb.read(readBackup(input.backupId));
    const volume = yield* copiedSource(context, input);
    if (Option.isNone(existing) || existing.value.state !== "done") {
      // A retry keeps the key its first attempt recorded.
      const key = Option.isSome(existing)
        ? existing.value.object_key
        : yield* objectKeyOf(volume.id, input.backupId);
      yield* insertRunning(context, input, volume, key);
      const written = yield* packAndUpload(context, input, volume, key, checkpoint).pipe(
        // Interrupted, the step runs again after a restart. Anything else ends it, a defect too.
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.void : finish(context, volume, input, null),
        ),
      );
      yield* finish(context, volume, input, written);
    }
    // Also runs on a resume past `finish`: remove the scratch copy once the record is done.
    yield* host.removeTree(`${scratchRoot}/${input.backupId}`);
    if (input.kind === "scheduled" && input.policyId !== null) {
      // The step's outcome is its own backup; a failed prune is retried on a later pass.
      yield* prune(context, volume, input.policyId).pipe(
        Effect.catch((error) =>
          Effect.logWarning("pruning after a scheduled backup failed", error).pipe(
            Effect.annotateLogs({ operation: context.operationId, volume: volume.id }),
          ),
        ),
      );
    }
  });

  const storeStep = Steps.define(StoreInput, {
    state: StoreState,
    run: (context, input, checkpoint) => runStore(context, input, checkpoint),
    cleanup: (context) =>
      discardAbandonedScratch(context).pipe(Effect.andThen(putBackUnreplaced(context))),
  });

  /** How a restore quiesces its volume: stop every mounter, readers included, recording none. */
  const restoreQuiet = Effect.fn("BackupSteps.restoreQuiet")(function* (volumeId: Ids.VolumeId) {
    const mounters = yield* readDb.read(affectedMountersOf(volumeId));
    const options: VolumeMounters.QuietOptions = {
      allowed: unitsOf(mounters),
      how: "restore",
      reason: "Stopped for a restore.",
      record: false,
    };
    return options;
  });

  /**
   * Records then stops every running or paused mounter, so `start` can restore them. A lost volume
   * is refused before anything stops; a mounter the restore may not stop blocks it.
   */
  const stop = Steps.define(VolumeInput, {
    state: StopState,
    run: Effect.fn("BackupSteps.stop")(function* (context, input, checkpoint) {
      const { target } = yield* prepared(input.volumeId);
      const options = yield* restoreQuiet(input.volumeId);
      const found = yield* writers
        .survey(context, [target], options)
        .pipe(Effect.catchTags({ VolumeLost: refuseLost }));
      const saved = yield* checkpoint.read;
      if (Option.isNone(saved)) {
        const mounters = Arr.filterMap(found, (writer) =>
          writer.resumeTo === "stopped"
            ? Result.failVoid
            : Result.succeed<Mounter>({ unit: writer.writer, state: writer.resumeTo }),
        );
        yield* checkpoint.write({ mounters });
      }
      yield* writers.quiesceAll(context.operationId, found, options.reason);
    }),
    cleanup: (context) => putBackUnreplaced(context),
  });

  /** Checks that ownership and quota project match the allocation; otherwise the restore failed. */
  const verifyVolume = Effect.fn("BackupSteps.verifyVolume")(function* (volumeId: Ids.VolumeId) {
    const { owner, allocation } = yield* prepared(volumeId);
    const root = yield* host.statRoot(allocation.directory);
    const uid = remapUid(owner.uid, offset);
    if (Option.isNone(root) || root.value.type !== "directory" || root.value.uid !== uid) {
      return yield* StepFailed.make({
        reason: "the restored volume is no longer owned by its owner",
      });
    }
    if (allocation.preparation.quota === "hard" && allocation.quotaProjectId !== null) {
      // Q_GETQUOTA reports per project regardless of directory, so also check the inode's project
      // id.
      const attr = yield* host.getVolumeProject(allocation.directory);
      if (attr.projectId !== allocation.quotaProjectId || !attr.inherit) {
        return yield* StepFailed.make({
          reason: `the restored volume's directory is charged to project ${attr.projectId}${attr.inherit ? "" : " without inheritance"}, not its quota project ${allocation.quotaProjectId}`,
        });
      }
      yield* host.getVolumeQuotaUsage(allocation.directory, allocation.quotaProjectId);
    }
    yield* host.invalidateDiskUsageCache(allocation.directory);
  });

  const finished = Effect.fn("BackupSteps.finished")(function* (id: Ids.BackupId) {
    const found = yield* readDb.read(readBackup(id));
    if (Option.isNone(found) || found.value.state !== "done" || found.value.sha256 === null) {
      return yield* StepFailed.make({ reason: `backup ${id} is not a finished backup` });
    }
    return { ...found.value, sha256: found.value.sha256 };
  });

  /**
   * Downloads the archive next to the volumes, verifying it against the recorded digest in the
   * same pass. It is saved as `restore.archive` (`0400`, owned by the volume's owner) in a root-owned
   * `0711` directory, so the restore worker can open it but nothing else running as the volume's
   * owner can list or replace it. The restore worker decides whether its contents may land in the
   * volume.
   */
  const fetch = Effect.fn("BackupSteps.fetch")(function* (
    context: Steps.StepContext,
    input: typeof ReplaceInput.Type,
    volume: VolumeRecord,
    owner: VolumeOwner,
  ) {
    const row = yield* finished(input.backupId);
    const destination = yield* resolve(row.destination_json, volume.organisationId, backupsDir);
    yield* room
      .admit("this restore", [{ path: scratchRoot, bytes: row.size_bytes ?? 0 }])
      .pipe(Effect.catchTags({ NoDiskRoom: noRoom }));
    yield* host.ensureVolumeDir(scratchRoot, {
      uid: HOST_ROOT_UID,
      gid: HOST_ROOT_GID,
      mode: SCRATCH_ROOT,
    });
    const directory = `${scratchRoot}/${context.operationId}`;
    yield* host.ensureVolumeDir(directory, {
      uid: HOST_ROOT_UID,
      gid: HOST_ROOT_GID,
      mode: SCRATCH_ROOT,
    });
    const digest = digester();
    const read = store
      .get(destination, row.object_key)
      .pipe(Stream.tap((chunk) => Effect.sync(() => digest.update(chunk))));
    yield* host.writeStreamToFile(directory, RESTORE_ARCHIVE, read, {
      mode: READ_ONLY,
      uid: remapUid(owner.uid, offset),
      gid: remapGid(owner.gid, offset),
      maxBytes: row.size_bytes ?? Number.MAX_SAFE_INTEGER,
    });
    const fetched = digest.finish();
    if (
      fetched.sha256 !== row.sha256 ||
      (row.size_bytes !== null && fetched.bytes !== row.size_bytes)
    ) {
      yield* host.removeTree(directory);
      return yield* StepFailed.make({
        reason: `backup ${input.backupId} no longer matches what was recorded`,
      });
    }
  }, Effect.scoped);

  /** Whether this restore's archive is still in scratch, as `check` left it. */
  const staged = (directory: string) =>
    host
      .statPath(directory, RESTORE_ARCHIVE)
      .pipe(Effect.map(Option.exists((found) => found.type === "file")));

  /**
   * The restore worker job: the recorded digest, the volume's full quota as the size limit, and
   * the paths `archiveOf` leaves alone.
   */
  const restoreJob = Effect.fn("BackupSteps.restoreJob")(function* (
    volume: VolumeRecord,
    owner: VolumeOwner,
    directory: string,
    sha256: string,
    archive: string,
    source: "backup" | "upload",
  ) {
    const storage = yield* host
      .storageOf(directory)
      .pipe(Effect.option, Effect.map(Option.getOrUndefined));
    const { exclude } = yield* readDb.read(archiveOf(volume.id, "restore"));
    const checked: CheckJob = {
      volume: "/v",
      archive: `/in/${archive}`,
      source,
      sha256,
      room: emptyRoomOf(volume, storage?.blockBytes ?? DEFAULT_BLOCK_BYTES),
      exclude,
    };
    const job: RestoreJob = {
      ...checked,
      shared:
        volume.shareGroupGid === null
          ? null
          : { ownerUid: owner.uid, shareGid: ownershipIn(volume, owner, offset).container.gid },
    };
    return job;
  });

  const sourceOf = (row: { readonly kind: BackupKind }) =>
    row.kind === "uploaded" ? ("upload" as const) : ("backup" as const);

  /** The check worker: as the volume's owner, shared or not, seeing only the archive. */
  const checkWorker = Effect.fn("BackupSteps.checkWorker")(function* (
    found: Effect.Success<ReturnType<typeof prepared>>,
    directory: string,
    row: { readonly kind: BackupKind; readonly sha256: string },
    workerImage: string,
  ) {
    const { volume, owner, allocation } = found;
    const { shared: _, ...job } = yield* restoreJob(
      volume,
      owner,
      allocation.directory,
      row.sha256,
      RESTORE_ARCHIVE,
      sourceOf(row),
    );
    const request: Steps.StepWorkerRequest = {
      kind: "restore-check",
      image: workerImage,
      entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
      command: AllocoWorker.commandOf("check", job),
      user: owner,
      mounts: [{ type: "folder", source: directory, target: "/in", readOnly: true }],
      limits: AllocoWorker.ARCHIVE_LIMITS,
      volume: volume.id,
    };
    return request;
  });

  /**
   * Fetches the archive into scratch and checks all of it as the restore will, before any server
   * stops or any safety backup is taken. A refused archive ends the restore having changed
   * nothing, its scratch removed.
   */
  const check = Steps.define(ReplaceInput, {
    state: CheckState,
    run: Effect.fn("BackupSteps.check")(function* (context, input, checkpoint) {
      const saved = yield* checkpoint.read;
      if (Option.isSome(saved)) return;
      const directory = `${scratchRoot}/${context.operationId}`;
      const what = `backup ${input.backupId}`;
      const refused = (failure: WorkerOutcome) =>
        Effect.fail(archiveFailure(failure, what, "restore"));
      const checking = Effect.gen(function* () {
        const found = yield* prepared(input.volumeId);
        yield* fetch(context, input, found.volume, found.owner);
        const row = yield* finished(input.backupId);
        const request = yield* checkWorker(found, directory, row, input.workerImage);
        yield* context
          .runWorker(request)
          .pipe(Effect.catchTags({ WorkerFailed: refused, WorkerDiskCapReached: refused }));
      });
      yield* checking.pipe(
        Effect.catch((error) => host.removeTree(directory).pipe(Effect.andThen(unchanged(error)))),
      );
      yield* checkpoint.write({ phase: "checked" });
    }),
    cleanup: (context) => discardAbandonedScratch(context),
  });

  /** The restore worker on the archive in `directory`, as the volume's owner or root if shared. */
  const restoreWorker = Effect.fn("BackupSteps.restoreWorker")(function* (
    found: Effect.Success<ReturnType<typeof prepared>>,
    directory: string,
    row: { readonly kind: BackupKind; readonly sha256: string },
    workerImage: string,
  ) {
    const { volume, owner, allocation, engineVolume } = found;
    const job = yield* restoreJob(
      volume,
      owner,
      allocation.directory,
      row.sha256,
      RESTORE_ARCHIVE,
      sourceOf(row),
    );
    const { shared } = ownershipIn(volume, owner, offset);
    const request: Steps.StepWorkerRequest = {
      kind: shared ? "restore-shared" : "restore",
      image: workerImage,
      entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
      command: AllocoWorker.commandOf("restore", job),
      ...(shared ? {} : { user: owner }),
      mounts: [
        { type: "volume", name: engineVolume, target: "/v" },
        { type: "folder", source: directory, target: "/in", readOnly: true },
      ],
      limits: AllocoWorker.ARCHIVE_LIMITS,
      volume: volume.id,
    };
    return request;
  });

  /**
   * Replaces the volume's contents with the backup's. Nothing changes until the worker may write:
   * every earlier failure (volume lost, no room, fetch failed, archive digest mismatch), or a
   * worker that reports leaving the volume as it was, ends the operation `failed` and restores its
   * servers. Once the worker may have written, the volume no longer holds what the servers ran
   * on, so a failure waits on a person with the safety backup pinned. A restored upload expires
   * with the commit that records the volume replaced.
   */
  const replace = Steps.define(ReplaceInput, {
    destructive: true,
    state: ReplaceState,
    run: Effect.fn("BackupSteps.replace")(function* (context, input, checkpoint) {
      const directory = `${scratchRoot}/${context.operationId}`;
      const what = `backup ${input.backupId}`;
      const saved = yield* Effect.map(checkpoint.read, Option.getOrUndefined);
      if (saved?.phase === "replaced") return yield* host.removeTree(directory);
      // A resumed attempt reads its own worker's verdict again; only a retry runs another worker
      // after one that may have written.
      const first = saved?.phase === "writing" ? saved.attempt : context.attempt;
      const wroteBefore = first < context.attempt;
      let writing = saved?.phase === "writing";
      let untouched = false;
      let safety = Option.none<Ids.BackupId>();
      const failed = (failure: WorkerOutcome) => {
        untouched = changedNothing(failure);
        return Effect.fail(archiveFailure(failure, what, "restore"));
      };
      const replacing = Effect.gen(function* () {
        const found = yield* prepared(input.volumeId);
        const { volume, owner, target } = found;
        const quiet = yield* restoreQuiet(input.volumeId);
        safety = yield* safetyOf(context, input.volumeId);
        // Refuse before anything is replaced: never restore a lost volume into a fresh one.
        yield* writers
          .survey(context, [target], quiet)
          .pipe(Effect.catchTags({ VolumeLost: refuseLost }));
        if (saved === undefined) {
          const kept = yield* staged(directory);
          if (!kept) yield* fetch(context, input, volume, owner);
          yield* checkpoint.write({ phase: "fetched" });
        }
        const row = yield* finished(input.backupId);
        const request = yield* restoreWorker(found, directory, row, input.workerImage);
        const run = context
          .runWorker(request)
          .pipe(Effect.catchTags({ WorkerFailed: failed, WorkerDiskCapReached: failed }));
        // Commit the pin with the phase before the worker starts, so the prior copy is kept
        // whatever the worker does to the volume.
        const startWriting = checkpoint
          .commit(
            Effect.as(
              Option.match(safety, {
                onNone: () => Effect.void,
                onSome: (id) => pinBeforeRestore(volume.id, id),
              }),
              {
                result: undefined,
                checkpoint: { phase: "writing" as const, attempt: first },
              },
            ),
          )
          .pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                writing = true;
              }),
            ),
          );
        yield* writes.exclusive(
          volume.id,
          writers.whileQuiet(
            context,
            [target],
            quiet,
            startWriting.pipe(Effect.andThen(run), Effect.andThen(verifyVolume(input.volumeId))),
          ),
        );
        // Record the write before its archive goes: a retry after a failed commit would run
        // the worker without it, and blame the volume for an archive it could not open.
        yield* checkpoint.commit(
          Effect.gen(function* () {
            yield* unpinAfterRestore(input.volumeId);
            const sql = yield* SqlClient.SqlClient;
            const now = yield* Clock.currentTimeMillis;
            const expired = yield* sql`
              UPDATE backup SET expires_at = ${now}
              WHERE id = ${input.backupId} AND kind = 'uploaded' AND expires_at > ${now}
              RETURNING size_bytes
            `.pipe(Rows.all(SizeRow));
            // Its Expires line on the volume's backups goes with it.
            const events = yield* Effect.forEach(
              expired,
              (row) => backupChanged(volume.projectId, input.backupId, "done", row.size_bytes, now),
              { concurrency: 1 },
            );
            return { result: undefined, events, checkpoint: { phase: "replaced" as const } };
          }),
        );
        yield* host.removeTree(directory);
      });
      // A restore that ends having changed nothing needs its archive no more.
      const ended = (error: { readonly message: string }) =>
        host.removeTree(directory).pipe(Effect.andThen(unchanged(error)));
      yield* replacing.pipe(
        Effect.catch((error) => {
          if (!writing) return ended(error);
          if (!untouched) return Effect.fail(error);
          if (wroteBefore) {
            return Effect.fail(
              StepFailed.make({
                reason: `${error.message}. An earlier attempt partially overwrote the volume. Restore the retained safety backup.`,
              }),
            );
          }
          // The worker left the volume as it was: it needs no pin.
          return checkpoint
            .commit(
              Effect.as(
                Option.match(safety, {
                  onNone: () => Effect.void,
                  onSome: (id) => unpinUnchanged(input.volumeId, id),
                }),
                { result: undefined, checkpoint: { phase: "fetched" as const } },
              ),
            )
            .pipe(Effect.andThen(ended(error)));
        }),
      );
    }),
    cleanup: (context) =>
      discardAbandonedScratch(context).pipe(Effect.andThen(putBackUnreplaced(context))),
  });

  /**
   * The safety backup this restore took before touching the volume. If the restore fails
   * part-way, a person recovers from it, regardless of retries and retention meanwhile. A restore
   * into a fresh volume has none.
   */
  const safetyOf = Effect.fn("BackupSteps.safetyOf")(function* (
    context: Steps.StepContext,
    volumeId: Ids.VolumeId,
  ) {
    const operation = yield* readDb.read(Journal.readOperation(context.operationId));
    const steps = Option.match(operation, { onNone: () => [], onSome: (found) => found.steps });
    const safety = Arr.findLast(
      steps,
      (step) =>
        step.tag === STEPS.store &&
        step.idx < context.stepIdx &&
        Predicate.hasProperty(step.checkpoint.input, "kind") &&
        step.checkpoint.input.kind === "safety" &&
        Predicate.hasProperty(step.checkpoint.input, "volumeId") &&
        step.checkpoint.input.volumeId === volumeId,
    );
    if (Option.isNone(safety)) return Option.none<Ids.BackupId>();
    const input = yield* decodeStoreInput(safety.value.checkpoint.input).pipe(
      Effect.mapError((error) =>
        StepFailed.make({ reason: `invalid safety backup input: ${error.message}` }),
      ),
    );
    return Option.some(input.backupId);
  });

  const stoppedBy = Effect.fn("BackupSteps.stoppedBy")(function* (
    context: { readonly operationId: Ids.OperationId; readonly stepIdx: number },
    volumeId: Ids.VolumeId,
  ) {
    const state = yield* VolumeMounters.earlierState(readDb, StopState, {
      operationId: context.operationId,
      beforeIdx: context.stepIdx,
      tag: STEPS.stop,
      key: "volumeId",
      resource: volumeId,
    });
    return Option.isSome(state) ? state.value.mounters : [];
  });

  /** Starts a mounter, then pauses it again if it was paused before the restore. */
  const putBack = Effect.fn("BackupSteps.putBack")(function* (
    operationId: Ids.OperationId,
    mounter: Mounter,
  ) {
    yield* reconciler.startFor(mounter.unit, { operationId });
    if (mounter.state === "paused") yield* reconciler.pauseFor(mounter.unit, { operationId });
  });

  /** Keeps a mounter stopped after the restore: sets it wanted stopped, so no pass starts it. */
  const keepStopped = (operationId: Ids.OperationId, mounter: Mounter) =>
    reconciler.stopFor(mounter.unit, {
      operationId,
      reason: "Kept stopped after a restore.",
      wanted: "stopped",
    });

  /**
   * If the restore ends before `replace` started writing, nothing changed: whichever step ended it
   * and why (failure or abandon), the mounters `stop` stopped are restored to how they were. Once
   * `replace` may have written, the volume no longer holds what they ran on, so they stay stopped
   * for a person. Restoring a mounter twice is harmless, so every step's cleanup does it.
   */
  const putBackUnreplaced = Effect.fn("BackupSteps.putBackUnreplaced")(function* (
    context: Steps.CleanupContext,
  ) {
    if (context.reason !== "abandon") return;
    const input = yield* decodeVolumeInput(context.input).pipe(
      Effect.mapError((error) =>
        StepFailed.make({ reason: `invalid restore cleanup input: ${error.message}` }),
      ),
    );
    // Includes this restore's own `stop`: even a partly failed `stop` recorded every mounter first.
    const mounters = yield* stoppedBy(
      { operationId: context.operationId, stepIdx: context.stepIdx + 1 },
      input.volumeId,
    );
    const put = (yield* replaceWrote(context.operationId, input.volumeId)) ? keepStopped : putBack;
    yield* Effect.forEach(mounters, (mounter) => put(context.operationId, mounter), {
      concurrency: 1,
      discard: true,
    });
  });

  /** Whether this restore's `replace` may have written into `volumeId`, per its checkpoint. */
  const replaceWrote = Effect.fn("BackupSteps.replaceWrote")(function* (
    operationId: Ids.OperationId,
    volumeId: Ids.VolumeId,
  ) {
    const wrote = (tag: string) =>
      VolumeMounters.earlierState(readDb, ReplaceState, {
        operationId,
        beforeIdx: Number.POSITIVE_INFINITY,
        tag,
        key: "volumeId",
        resource: volumeId,
      }).pipe(
        Effect.map(Option.exists((found) => found.phase !== "fetched")),
        // An unreadable checkpoint says nothing about what was written, so assume it was.
        Effect.catchTags({ StepFailed: () => Effect.succeed(true) }),
      );
    return yield* wrote(STEPS.replace);
  });

  const start = Steps.define(StartInput, {
    run: Effect.fn("BackupSteps.start")(function* (context, input) {
      const mounters = yield* stoppedBy(context, input.volumeId);
      const put = input.keepStopped ? keepStopped : putBack;
      yield* Effect.forEach(mounters, (mounter) => put(context.operationId, mounter), {
        concurrency: 1,
        discard: true,
      });
    }),
  });

  return BackupSteps.of({
    steps: {
      [STEPS.copy]: copy,
      [STEPS.store]: storeStep,
      [STEPS.check]: check,
      [STEPS.stop]: stop,
      [STEPS.replace]: replace,
      [STEPS.start]: start,
    },
  });
});

export const layer = (options?: Options) => Layer.effect(BackupSteps, make(options));
