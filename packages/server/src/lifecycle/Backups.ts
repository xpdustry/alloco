/**
 * Backup records and the operations that create and restore them.
 *
 * Records belong to a project and outlive the servers and volumes they came from: a backup can be
 * restored into any volume of the project. Downloading the archive takes Data write on the project.
 * - A backup locks the volume and every writer until its copy is taken.
 * - A restore locks the target volume and every mounter for its whole run. It requires Data full
 *   on the project plus Power write on each mounter (writable or read-only); recovery checks
 *   these again.
 * - Restoring a backup that includes managed files also requires Config write on the project, and
 *   downloading one requires revealing secrets.
 *
 * Every sweep reconciles records with their destination: an interrupted deletion finishes, a
 * record whose archive is verifiably gone becomes `missing`, and failed and safety backups beyond
 * each volume's retention are deleted.
 */
import { Access, Ids } from "@alloco/contract";
import { Retention } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient, type Statement } from "effect/sql";
import * as Stream from "effect/Stream";

import {
  Authorizer,
  type ReadFailure,
  type RunFailure,
  type RunOptions,
  type Seen,
} from "#access/Authorizer.ts";
import type { Forbidden } from "#access/Errors.ts";
import type { Check } from "#access/Policy.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { BackupStore } from "#backup-store/BackupStore.ts";
import { type Destination, digester } from "#backup-store/Destination.ts";
import {
  BackupCorrupt,
  type BackupDestinationInvalid,
  type BackupNotFound,
  type BackupStoreError,
} from "#backup-store/Errors.ts";
import type { OperationBusy } from "#ops/Errors.ts";
import * as Locks from "#ops/Locks.ts";
import { OperationRunner, type Submission } from "#ops/OperationRunner.ts";
import type * as Steps from "#ops/Steps.ts";
import {
  BackupState,
  backupChanged,
  claimDeletion,
  isRestoreSource,
  pinnedBeforeRestore,
} from "#storage/BackupRecords.ts";
import * as DiskRoom from "#storage/DiskRoom.ts";
import { isPrepared, preparationSteps } from "#storage/VolumeProvisioner.ts";
import {
  type VolumeRecord,
  affectedMountersOf,
  fetchVolume,
  writersOf,
} from "#storage/VolumeRows.ts";
import { Volumes } from "#storage/Volumes.ts";
import { type CommitFailure, CommitCoordinator } from "#store/Commit.ts";
import { type StoreFailure, NotFound, Conflict } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";

import { fetchPolicy } from "./BackupPolicies.ts";
import {
  backupClaims,
  BackupKind,
  BackupRow as StepBackupRow,
  deleter,
  scratchRootOf,
  STEPS,
} from "./BackupSteps.ts";
import { DEFAULT_BACKUPS_DIR, NODE_LOCAL, resolver, StoredDestination } from "./BackupTargets.ts";

interface BackupRecord {
  readonly id: Ids.BackupId;
  readonly projectId: Ids.ProjectId;
  readonly policyId: Ids.BackupPolicyId | null;
  readonly kind: typeof BackupKind.Type;
  /** The volume and its name at backup time; it may have been deleted since. */
  readonly volume: { readonly id: Ids.VolumeId; readonly name: string };
  readonly destination: StoredDestination;
  readonly state: typeof BackupState.Type;
  readonly sizeBytes: number | null;
  readonly sha256: string | null;
  /** Whether the archive includes the volume's managed files, rendered secrets included. */
  readonly includesManagedFiles: boolean;
  readonly createdAt: DateTime.Utc;
  readonly finishedAt: DateTime.Utc | null;
}

/** A finished backup's archive, streamed from its destination and verified while streaming. */
interface Archive {
  /** `tar.zst`, or `tar` for a backup from before backups were compressed. */
  readonly format: "tar.zst" | "tar";
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly bytes: Stream.Stream<
    Uint8Array,
    BackupStoreError | BackupDestinationInvalid | BackupNotFound | BackupCorrupt
  >;
}

type SubmitFailure = RunFailure<OperationBusy | Conflict> | NotFound | StoreFailure;

type ResolveFailure = Effect.Error<ReturnType<Effect.Success<typeof resolver>>>;

type DeleteFailure =
  | RunFailure<NotFound | Conflict>
  | NotFound
  | ResolveFailure
  | BackupStoreError
  | BackupDestinationInvalid
  | StoreFailure
  | CommitFailure;

type DownloadFailure =
  | ReadFailure<Forbidden | NotFound>
  | NotFound
  | Conflict
  | ResolveFailure
  | BackupStoreError
  | BackupDestinationInvalid
  | StoreFailure;

interface Shape {
  readonly list: (
    principal: Principal,
    project: Ids.ProjectId,
  ) => Effect.Effect<Seen<ReadonlyArray<BackupRecord>>, ReadFailure<Forbidden | NotFound>>;
  readonly get: (
    principal: Principal,
    backup: Ids.BackupId,
  ) => Effect.Effect<Seen<BackupRecord>, ReadFailure<Forbidden | NotFound>>;
  /**
   * The checks for restoring `backup`, read before anything else about it: `volume.restore` on
   * the destination volume (`target`, else the backed-up volume).
   */
  readonly restoreChecks: (
    backup: Ids.BackupId,
    target?: Ids.VolumeId,
  ) => Effect.Effect<Arr.NonEmptyReadonlyArray<Access.Check>, NotFound | StoreFailure>;
  /**
   * Claims the backup, removes the archive from its destination, then deletes the record. If the
   * removal fails, the record stays `deleting` and the next sweep finishes it.
   */
  readonly delete: (
    principal: Principal,
    backup: Ids.BackupId,
    options?: RunOptions,
  ) => Effect.Effect<void, DeleteFailure>;
  /** Streams a finished backup's archive to a caller who may restore it into its project. */
  readonly download: (
    principal: Principal,
    backup: Ids.BackupId,
  ) => Effect.Effect<Archive, DownloadFailure>;
  /** A manual backup of one volume, quiescing its writers. Kept until someone deletes it. */
  readonly backup: (
    principal: Principal,
    volume: Ids.VolumeId,
    options?: RunOptions,
  ) => Effect.Effect<Ids.OperationId, SubmitFailure>;
  /** A scheduled backup run by the policy scheduler; its policy prunes it. */
  readonly scheduled: (
    volume: Ids.VolumeId,
  ) => Effect.Effect<
    Ids.OperationId,
    OperationBusy | Conflict | CommitFailure | NotFound | StoreFailure
  >;
  /**
   * Retention hook: for failed backups that ended before `before`, removes their partial archive,
   * then their record. A backup whose archive cannot be removed now is kept for the next pass.
   */
  readonly expireFailed: (before: number) => Effect.Effect<number, StoreFailure>;
  /**
   * Replaces a volume's contents with the backup in place, after taking a safety backup. The
   * target is the backed-up volume, or `volumeId` in the same project; a volume no server has
   * mounted yet is prepared first.
   */
  readonly restore: (
    principal: Principal,
    backup: Ids.BackupId,
    input: { readonly keepStopped: boolean; readonly volumeId?: Ids.VolumeId | undefined },
    options?: RunOptions,
  ) => Effect.Effect<Ids.OperationId, SubmitFailure | NotFound | Conflict>;
  /**
   * Level-triggered cleanup: finishes every claimed deletion and deletes failed and safety backups
   * beyond each volume's retention. Failures are retried on the next pass.
   */
  readonly settle: Effect.Effect<ReadonlyArray<Ids.BackupId>, StoreFailure>;
  /**
   * Finishes deleting `backups`, which were claimed elsewhere (a volume deletion claims all its
   * backups). Failures stay `deleting` for the next sweep. Returns the ids it finished.
   */
  readonly finishDeletions: (
    backups: ReadonlyArray<Ids.BackupId>,
  ) => Effect.Effect<ReadonlyArray<Ids.BackupId>, StoreFailure>;
  /**
   * Lists every destination that holds finished backups. A record whose archive is gone becomes
   * `missing`; one whose archive reappeared becomes `done` again. Then sweeps leftovers of
   * interrupted uploads. A destination that cannot be listed changes nothing.
   */
  readonly checkArchives: Effect.Effect<
    { readonly missing: ReadonlyArray<Ids.BackupId>; readonly found: ReadonlyArray<Ids.BackupId> },
    StoreFailure | CommitFailure
  >;
}

export class Backups extends Context.Service<Backups, Shape>()("alloco/lifecycle/Backups") {}

const Row = Schema.Struct({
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
  created_at: Schema.Int,
  finished_at: Schema.NullOr(Schema.Int),
});
type Row = typeof Row.Type;
const PolicyIdRow = Schema.Struct({ backup_policy_id: Schema.NullOr(Ids.BackupPolicyId) });
const StateRow = Schema.Struct({ state: BackupState });

const OrgRow = Schema.Struct({ organisation_id: Ids.OrgId });

const SweptRow = Schema.Struct({
  ...StepBackupRow.fields,
  organisation_id: Ids.OrgId,
  volume_id: Ids.VolumeId,
});
type SweptRow = typeof SweptRow.Type;

const recordOf = (row: Row): BackupRecord => ({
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
  createdAt: DateTime.makeUnsafe(row.created_at),
  finishedAt: row.finished_at === null ? null : DateTime.makeUnsafe(row.finished_at),
});

const selectRows = (where: (sql: SqlClient.SqlClient) => Statement.Fragment) =>
  SqlClient.SqlClient.use(
    (sql) => sql`
      SELECT id, project_id, backup_policy_id, kind, volume_id, volume_name, destination_json,
        object_key, state, size_bytes, sha256, managed_files, created_at, finished_at
      FROM backup WHERE ${where(sql)} ORDER BY seq DESC
    `,
  );

const rowOf = (backup: Ids.BackupId) =>
  selectRows((sql) => sql`id = ${backup}`).pipe(
    Rows.oneOr(Row, () => NotFound.make({ resource: backup })),
  );

/**
 * Every backup with its organisation and volume, in any state. `where` filters on the `b` alias.
 */
const sweptRows = (where: (sql: SqlClient.SqlClient) => Statement.Fragment) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT b.id, b.project_id, b.kind, b.state, b.object_key, b.destination_json, b.size_bytes,
        b.sha256, b.seq, b.created_at, j.organisation_id, b.volume_id
      FROM backup b JOIN project j ON j.id = b.project_id
      WHERE ${where(sql)}
      ORDER BY b.seq DESC
    `.pipe(Rows.all(SweptRow)),
  );

const refuseUnlessFinished = (backup: Ids.BackupId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`SELECT state FROM backup WHERE id = ${backup}`.pipe(
      Rows.oneOption(StateRow),
      Effect.flatMap((row) =>
        Option.isSome(row) && row.value.state === "done"
          ? Effect.void
          : Conflict.make({
              code: "restore_refused",
              detail: "The backup is no longer a finished backup: it is being deleted or gone.",
            }),
      ),
    ),
  );

const refuseManualPastLimit = (volume: Ids.VolumeId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT count(*) AS count FROM backup
      WHERE volume_id = ${volume} AND kind = 'manual' AND state <> 'failed'
    `.pipe(
      Rows.count,
      Effect.flatMap((count) =>
        count < Retention.MANUAL_BACKUPS_MAX
          ? Effect.void
          : Conflict.make({
              code: "backup_limit",
              detail: `The volume already has ${count} manual backups; delete one before taking another.`,
            }),
      ),
    ),
  );

/**
 * In the submitting transaction: refuses if the volume's mounters differ from the ones the
 * operation locks and was authorized for. Otherwise a mount added since the read could make the
 * copy pause or stop a server it holds no lock for.
 */
const refuseIfMountersChanged = (
  volume: Ids.VolumeId,
  locked: ReadonlyArray<Ids.UnitId>,
  read: typeof writersOf,
) =>
  Effect.flatMap(Effect.orDie(read(volume)), (rows) => {
    const now = new Set(Arr.map(rows, (row) => row.unitId));
    return now.size === new Set(locked).size && Arr.every(locked, (unit) => now.has(unit))
      ? Effect.void
      : Conflict.make({
          code: "volume_in_use",
          detail: "The servers using this volume changed. Try again.",
        });
  });

/** Refuses submitting a backup whose planned S3 integration was deleted since planning. */
export const refuseIfDestinationGone = Effect.fn("Backups.refuseIfDestinationGone")(function* (
  destination: StoredDestination | undefined,
) {
  if (destination === undefined || destination.kind !== "s3") return;
  const sql = yield* SqlClient.SqlClient;
  const count = yield* sql`
    SELECT count(*) AS count FROM integration WHERE id = ${destination.integrationId}
  `.pipe(Rows.count, Effect.orDie);
  if (count === 0) {
    return yield* Conflict.make({
      code: "backup_destination_invalid",
      detail: "The backup destination's integration was deleted. Try again.",
    });
  }
});

/** Resolves the volume, its backup destination, and the steps of one backup. */
export const backupSteps = Effect.fn("Backups.backupSteps")(function* (
  volumeId: Ids.VolumeId,
  kind: typeof BackupKind.Type,
  workerImage: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const volume = yield* fetchVolume(volumeId);
  const [row] = yield* sql`SELECT backup_policy_id FROM volume WHERE id = ${volumeId}`.pipe(
    Rows.all(PolicyIdRow),
  );
  const policyId = row?.backup_policy_id ?? null;
  const policy =
    policyId === null
      ? Option.none()
      : yield* fetchPolicy(policyId).pipe(
          Effect.asSome,
          Effect.catchTags({ NotFound: () => Effect.succeedNone }),
        );
  const destination = Option.match(policy, {
    onNone: () => NODE_LOCAL,
    onSome: (found) => found.destination,
  });
  const backupId = yield* Ids.make("bak");
  const steps: ReadonlyArray<Steps.StepDefinition> = [
    { tag: STEPS.copy, input: { volumeId, backupId, kind, workerImage } },
    {
      tag: STEPS.store,
      input: {
        volumeId,
        backupId,
        kind,
        policyId: Option.isSome(policy) ? policyId : null,
        destination,
      },
    },
  ];
  return { volume, steps, destination };
});

const refused = (detail: string) => Conflict.make({ code: "restore_refused", detail });

/**
 * Extra checks for a backup that includes managed files: its bytes may contain rendered secrets
 * of any server in the project, so it requires Config write on the project (the right that
 * allows revealing them).
 */
const revealOf = (row: Row): ReadonlyArray<Check> =>
  row.managed_files === 1
    ? [{ action: "config.write", targets: { scope: Access.projectScope(row.project_id) } }]
    : [];

/**
 * Checks whether `volume` can receive a restore of a `project` backup, returning `true` when the
 * volume is fresh and must be prepared first (or `false` when already prepared). Refuses volumes
 * in another project or fresh volumes with no owner.
 */
const restorableInto = (volume: VolumeRecord, project: Ids.ProjectId) => {
  if (volume.projectId !== project) {
    return refused("Choose a volume in the same project as this backup.");
  }
  const fresh = volume.allocation === null || !isPrepared(volume.allocation.preparation);
  return fresh && volume.owner === null
    ? refused(
        `${volume.name} has no owner. Mount it on a server or create a volume with an owner before restoring.`,
      )
    : Effect.succeed(fresh);
};

/**
 * The steps of one restore into `target` (default: the backed-up volume). A volume no server has
 * prepared yet is prepared first, with nothing to stop or keep. Otherwise its mounters are
 * stopped and a safety backup is taken. Then the contents are replaced and the mounters restarted
 * unless `keepStopped`. Also returns the units it stops, for the caller to lock.
 */
const restoreSteps = Effect.fn("Backups.restoreSteps")(function* (
  backupId: Ids.BackupId,
  keepStopped: boolean,
  workerImage: string,
  target?: Ids.VolumeId,
) {
  const row = yield* rowOf(backupId);
  if (row.state !== "done") return yield* refused("Only a finished backup restores.");
  const volume = yield* fetchVolume(target ?? row.volume_id);
  const fresh = yield* restorableInto(volume, row.project_id);
  const mounters = yield* affectedMountersOf(volume.id);
  const safety = fresh ? undefined : yield* backupSteps(volume.id, "safety", workerImage);
  const steps: ReadonlyArray<Steps.StepDefinition> = [
    ...(fresh ? preparationSteps(volume.id, { workerImage }) : []),
    { tag: STEPS.stop, input: { volumeId: volume.id } },
    ...(safety?.steps ?? []),
    { tag: STEPS.replace, input: { volumeId: volume.id, backupId, workerImage } },
    { tag: STEPS.start, input: { volumeId: volume.id, keepStopped } },
  ];
  return {
    volume,
    steps,
    units: Arr.dedupe(Arr.map(mounters, (mounter) => mounter.unitId)),
    archiveBytes: row.size_bytes ?? 0,
    safetyDestination: safety?.destination,
    reveal: revealOf(row),
  };
});

const beyond = (rows: ReadonlyArray<SweptRow>, kept: number) => {
  const seen = new Map<Ids.VolumeId, number>();
  return Arr.filter(rows, (row) => {
    const count = (seen.get(row.volume_id) ?? 0) + 1;
    seen.set(row.volume_id, count);
    return count > kept;
  });
};

const destinationKey = (row: SweptRow) => {
  const stored = row.destination_json;
  return stored.kind === "local"
    ? "local"
    : Arr.join(
        [
          row.organisation_id,
          stored.integrationId,
          stored.bucket,
          stored.region,
          stored.prefix,
          stored.addressing,
        ],
        " ",
      );
};

export interface Options {
  /** alloco's own pinned image, used to run the contained worker for backups and restores. */
  readonly workerImage: string;
  readonly backupsDir?: string;
  /** The volumes directory; backup copies are staged in scratch space beside it. */
  readonly volumesDir?: string;
}

const make = Effect.fn("Backups.make")(function* (options: Options) {
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const operationRunner = yield* OperationRunner;
  const store = yield* BackupStore;
  const commits = yield* CommitCoordinator;
  const resolve = yield* resolver;
  const deletion = yield* deleter;
  const backupsDir = options.backupsDir ?? DEFAULT_BACKUPS_DIR;
  const scratchRoot = scratchRootOf(options.volumesDir);
  const room = yield* DiskRoom.DiskRoom;
  const volumes = yield* Volumes;

  /**
   * Refuses exactly as the submission's authorizer would. No extra ids are referenced, so none can
   * be invalid.
   */
  const admitted = (principal: Principal, checks: Arr.NonEmptyReadonlyArray<Access.Check>) =>
    authorizer.admits(principal, checks).pipe(Effect.catchTags({ Invalid: Effect.die }));

  /**
   * Refuses a backup or restore up front if the node's disk (minus its reserve) has no room for its
   * copies, or if the volume cannot be fully measured. The steps re-check and reserve their own
   * share as they run. If the volume walk fails outright, the copy step reports why.
   */
  const refuseWithoutRoom = Effect.fn("Backups.refuseWithoutRoom")(function* (
    what: string,
    volumeId: Ids.VolumeId,
    copied: StoredDestination | undefined,
    restored: number,
  ) {
    const archive =
      copied === undefined
        ? Option.none<number>()
        : yield* volumes.measureArchive(volumeId).pipe(
            Effect.asSome,
            Effect.catchTags({
              VolumeUnmeasurable: (refusal) =>
                Conflict.make({ code: "volume_unmeasurable", detail: refusal.message }),
            }),
            Effect.catchIf(
              (error) => error._tag !== "Conflict",
              () => Effect.succeedNone,
            ),
          );
    const claims = [
      ...(copied === undefined || Option.isNone(archive)
        ? []
        : backupClaims(scratchRoot, backupsDir, copied, archive.value)),
      ...(restored > 0 ? [{ path: scratchRoot, bytes: restored }] : []),
    ];
    yield* room.check(what, claims).pipe(
      Effect.catchTags({
        NoDiskRoom: (refusal) => Conflict.make({ code: "node_disk_full", detail: refusal.message }),
        HostFsError: Effect.die,
      }),
    );
  });

  const backupSubmission = Effect.fn("Backups.backupSubmission")(function* (
    volumeId: Ids.VolumeId,
    kind: typeof BackupKind.Type,
  ) {
    return yield* readDb.read(
      Effect.gen(function* () {
        const { volume, steps, destination } = yield* backupSteps(
          volumeId,
          kind,
          options.workerImage,
        );
        const writers = yield* writersOf(volumeId);
        const units = Arr.dedupe(Arr.map(writers, (writer) => writer.unitId));
        const submission: Submission<Conflict> = {
          kind: "volume.backup",
          scope: Access.projectScope(volume.projectId),
          steps,
          locks: [Locks.volumeLock(volumeId), ...Arr.map(units, Locks.unitLock)],
          // A backup stops or pauses each writer, then restores it.
          requiredChecks: Arr.map(units, (unit) => ({
            action: "power.restart",
            targets: { unit },
          })),
          refs: { volumeId },
          input: { volumeId, kind },
          request: { volume: volumeId },
          beforeInsert: () =>
            Effect.andThen(
              refuseIfDestinationGone(destination),
              refuseIfMountersChanged(volumeId, units, writersOf),
            ),
        };
        return { scope: Access.projectScope(volume.projectId), submission, destination };
      }),
    );
  });

  const list: Shape["list"] = (principal, project) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.require("backup.list", { scope: Access.projectScope(project) }),
        selectRows((sql) => sql`project_id = ${project}`).pipe(
          Rows.all(Row),
          Effect.map(Arr.map(recordOf)),
        ),
      ),
    );

  const get: Shape["get"] = (principal, backup) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        const row = yield* rowOf(backup);
        yield* viewer.require("backup.list", { scope: Access.projectScope(row.project_id) });
        return recordOf(row);
      }),
    );

  const restoreChecks: Shape["restoreChecks"] = (backup, target) =>
    readDb.read(
      // Also checks the backup itself: a backup in a project the caller cannot see is not found,
      // whatever target volume they name.
      Effect.map(rowOf(backup), (row): Arr.NonEmptyReadonlyArray<Access.Check> => [
        { action: "backup.list", targets: { scope: Access.projectScope(row.project_id) } },
        { action: "volume.restore", targets: { volume: target ?? row.volume_id } },
        ...revealOf(row),
      ]),
    );

  const owned = (backup: Ids.BackupId) =>
    readDb.read(
      SqlClient.SqlClient.use((sql) =>
        Effect.gen(function* () {
          const row = yield* rowOf(backup);
          const [project] = yield* sql`
          SELECT organisation_id FROM project WHERE id = ${row.project_id}
        `.pipe(Rows.all(OrgRow));
          if (project === undefined) return yield* NotFound.make({ resource: backup });
          return { row, org: project.organisation_id };
        }),
      ),
    );

  const remove: Shape["delete"] = Effect.fn("Backups.delete")(
    function* (principal, backup, runOptions) {
      const { row, org } = yield* owned(backup);
      yield* authorizer.run(
        principal,
        "backup.delete",
        { scope: Access.projectScope(row.project_id), resource: backup },
        { backup },
        Effect.fn("Backups.claimBody")(function* (proof) {
          const current = yield* rowOf(proof.targets.resource);
          if (current.state === "running") {
            return yield* Conflict.make({
              code: "backup_in_use",
              detail: "This backup is still being made; delete it once it is done or failed.",
            });
          }
          const now = yield* Clock.currentTimeMillis;
          const claimed = yield* claimDeletion(current, now);
          if (!claimed.result) {
            return yield* Conflict.make({
              code: "backup_in_use",
              detail: "A restore is still reading this backup; delete it once the restore is over.",
            });
          }
          return { result: undefined, events: claimed.events };
        }),
        runOptions,
      );
      yield* deletion.finish(commits.commit, row, org, backupsDir);
    },
  );

  const download: Shape["download"] = Effect.fn("Backups.download")(function* (principal, backup) {
    const { row, org } = yield* owned(backup);
    yield* authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.require("backup.download", {
          scope: Access.projectScope(row.project_id),
          resource: backup,
        }),
        // The archive goes to the caller in plaintext, so it requires `secret.reveal` (which no
        // token has).
        row.managed_files === 1
          ? viewer.require("secret.reveal", { scope: Access.projectScope(row.project_id) })
          : Effect.void,
      ),
    );
    if (row.state !== "done" || row.sha256 === null || row.size_bytes === null) {
      return yield* Conflict.make({
        code: "backup_unavailable",
        detail: "Only a finished backup downloads.",
      });
    }
    const destination = yield* resolve(row.destination_json, org, backupsDir);
    const found = yield* store.head(destination, row.object_key);
    if (Option.isNone(found)) {
      return yield* Conflict.make({
        code: "backup_unavailable",
        detail: "The backup's archive is no longer in its destination.",
      });
    }
    const sha256 = row.sha256;
    const sizeBytes = row.size_bytes;
    const digest = digester();
    // Verified after the last byte is sent: a corrupt archive ends the download with an error.
    const checked = Stream.fromEffectDrain(
      Effect.suspend(() => {
        const read = digest.finish();
        return read.sha256 === sha256 && read.bytes === sizeBytes
          ? Effect.void
          : BackupCorrupt.make({
              key: row.object_key,
              expected: `${sizeBytes} bytes, sha256 ${sha256}`,
              actual: `${read.bytes} bytes, sha256 ${read.sha256}`,
            });
      }),
    );
    const bytes = store.get(destination, row.object_key).pipe(
      Stream.tap((chunk) => Effect.sync(() => digest.update(chunk))),
      Stream.concat(checked),
    );
    const format = row.object_key.endsWith(".tar.zst") ? "tar.zst" : "tar";
    return { format, sizeBytes, sha256, bytes };
  });

  const backup: Shape["backup"] = Effect.fn("Backups.backup")(
    function* (principal, volumeId, runOptions) {
      const { scope, submission, destination } = yield* backupSubmission(volumeId, "manual");
      // Check rights first, because a no-room refusal reveals the volume's size and the node's free
      // space.
      yield* admitted(principal, [
        { action: "backup.create", targets: { scope } },
        ...(submission.requiredChecks ?? []),
      ]);
      yield* refuseWithoutRoom("this backup", volumeId, destination, 0);
      return yield* operationRunner.submit(
        principal,
        "backup.create",
        { scope },
        {
          ...submission,
          beforeInsert: (actor, operation) =>
            Effect.andThen(
              submission.beforeInsert?.(actor, operation) ?? Effect.void,
              refuseManualPastLimit(volumeId),
            ),
        },
        runOptions,
      );
    },
  );

  const scheduled: Shape["scheduled"] = Effect.fn("Backups.scheduled")(function* (volumeId) {
    const { scope, submission, destination } = yield* backupSubmission(volumeId, "scheduled");
    yield* refuseWithoutRoom("this backup", volumeId, destination, 0);
    return yield* operationRunner.submitSystem(
      "backup policy",
      "backup.create",
      { scope },
      submission,
    );
  });

  const restore: Shape["restore"] = Effect.fn("Backups.restore")(
    function* (principal, backupId, input, runOptions) {
      const checks = yield* restoreChecks(backupId, input.volumeId);
      yield* admitted(principal, checks);
      const { volume, steps, units, archiveBytes, safetyDestination, reveal } = yield* readDb.read(
        restoreSteps(backupId, input.keepStopped, options.workerImage, input.volumeId),
      );
      yield* refuseWithoutRoom("this restore", volume.id, safetyDestination, archiveBytes);
      return yield* operationRunner.submit(
        principal,
        "volume.restore",
        { volume: volume.id },
        {
          kind: "volume.restore",
          scope: Access.projectScope(volume.projectId),
          steps,
          locks: [Locks.volumeLock(volume.id), ...Arr.map(units, Locks.unitLock)],
          refs: { volumeId: volume.id, sourceBackupId: backupId },
          input: { volumeId: volume.id, backupId, keepStopped: input.keepStopped },
          request: { backup: backupId, keepStopped: input.keepStopped, volume: volume.id },
          requiredChecks: reveal,
          beforeInsert: () =>
            Effect.andThen(
              refuseUnlessFinished(backupId),
              Effect.andThen(
                refuseIfDestinationGone(safetyDestination),
                refuseIfMountersChanged(volume.id, units, affectedMountersOf),
              ),
            ),
        },
        runOptions,
      );
    },
  );

  const deleteSwept = (row: SweptRow) =>
    row.state === "deleting"
      ? Effect.as(deletion.finish(commits.commit, row, row.organisation_id, backupsDir), true)
      : deletion.remove(commits.commit, row, row.organisation_id, backupsDir);

  const sweepOne = (row: SweptRow) =>
    deleteSwept(row).pipe(
      Effect.map((deleted) => (deleted ? Option.some(row.id) : Option.none<Ids.BackupId>())),
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning("a backup deletion failed; the next sweep retries it", error).pipe(
            Effect.annotateLogs({ backup: row.id }),
          ),
          Option.none<Ids.BackupId>(),
        ),
      ),
    );

  const settle: Shape["settle"] = Effect.gen(function* () {
    const [claimed, safety] = yield* readDb.read(
      Effect.all(
        [
          sweptRows((sql) => sql`b.state = 'deleting'`),
          sweptRows(
            (sql) =>
              sql`b.kind = 'safety' AND b.state IN ('done', 'missing')
                AND NOT ${pinnedBeforeRestore(sql, sql`b.id`)}`,
          ),
        ],
        { concurrency: 1 },
      ),
    );
    const doomed = [...claimed, ...beyond(safety, Retention.SAFETY_BACKUPS_KEPT)];
    const deleted = yield* Effect.forEach(doomed, sweepOne, { concurrency: 1 });
    return Arr.getSomes(deleted);
  }).pipe(Effect.withSpan("Backups.settle"));

  const expireFailed: Shape["expireFailed"] = (before) =>
    readDb
      .read(
        sweptRows(
          (sql) => sql`b.state = 'failed' AND coalesce(b.finished_at, b.created_at) < ${before}`,
        ),
      )
      .pipe(
        Effect.flatMap((rows) => Effect.forEach(rows, sweepOne, { concurrency: 1 })),
        Effect.map((deleted) => Arr.getSomes(deleted).length),
        Effect.withSpan("Backups.expireFailed"),
      );

  const finishDeletions: Shape["finishDeletions"] = (ids) =>
    ids.length === 0
      ? Effect.succeed([])
      : Effect.gen(function* () {
          const rows = yield* readDb.read(
            sweptRows((sql) => sql`b.state = 'deleting' AND ${sql.in("b.id", ids)}`),
          );
          const deleted = yield* Effect.forEach(rows, sweepOne, { concurrency: 1 });
          return Arr.getSomes(deleted);
        }).pipe(Effect.withSpan("Backups.finishDeletions"));

  const listed = (destination: Destination, rows: ReadonlyArray<SweptRow>) =>
    store.list(destination).pipe(
      Effect.map((objects) => Option.some(new Set(Arr.map(objects, (object) => object.key)))),
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning("a backup destination could not be listed", error).pipe(
            Effect.annotateLogs({ backups: rows.length }),
          ),
          Option.none<ReadonlySet<string>>(),
        ),
      ),
    );

  /**
   * Sweeps leftovers of interrupted uploads from every destination this node's records name, and
   * from the node's own directory. Only touches keys of this node's records that are not
   * currently being written.
   */
  const sweepStaging = Effect.gen(function* () {
    const rows = yield* readDb.read(sweptRows((sql) => sql`1 = 1`));
    let local = false;
    for (const group of Object.values(Arr.groupBy(rows, destinationKey))) {
      const [first] = group;
      if (first === undefined) continue;
      local ||= first.destination_json.kind === "local";
      const destination = yield* resolve(
        first.destination_json,
        first.organisation_id,
        backupsDir,
      ).pipe(Effect.option);
      if (Option.isNone(destination)) continue;
      const owned = new Set(
        Arr.map(
          Arr.filter(group, (row) => row.state !== "running"),
          (row) => row.object_key,
        ),
      );
      yield* store
        .sweepStaging(destination.value, (key) => owned.has(key))
        .pipe(Effect.catch((error) => Effect.logWarning("sweeping backup staging failed", error)));
    }
    if (!local) {
      yield* store
        .sweepStaging({ kind: "local", root: backupsDir }, () => false)
        .pipe(Effect.catch((error) => Effect.logWarning("sweeping backup staging failed", error)));
    }
  });

  const checkArchives: Shape["checkArchives"] = Effect.gen(function* () {
    const rows = yield* readDb.read(sweptRows((sql) => sql`b.state IN ('done', 'missing')`));
    const groups = Arr.groupBy(rows, destinationKey);
    const missing: Array<SweptRow> = [];
    const found: Array<SweptRow> = [];
    for (const group of Object.values(groups)) {
      const [first] = group;
      if (first === undefined) continue;
      const destination = yield* resolve(
        first.destination_json,
        first.organisation_id,
        backupsDir,
      ).pipe(Effect.option);
      if (Option.isNone(destination)) continue;
      const keys = yield* listed(destination.value, group);
      if (Option.isNone(keys)) continue;
      for (const row of group) {
        const present = keys.value.has(row.object_key);
        if (row.state === "done" && !present) missing.push(row);
        if (row.state === "missing" && present) found.push(row);
      }
    }
    yield* sweepStaging;
    if (missing.length === 0 && found.length === 0) return { missing: [], found: [] };
    return yield* commits.commit(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = yield* Clock.currentTimeMillis;
        // Only update rows still in the listed state: a claim or restore since the listing wins.
        const lost = yield* Effect.forEach(
          missing,
          (row) =>
            Effect.flatMap(isRestoreSource(row.id), (pinned) =>
              pinned
                ? Effect.succeed([])
                : sql`
                    UPDATE backup SET state = 'missing' WHERE id = ${row.id} AND state = 'done'
                    RETURNING id
                  `.pipe(Effect.map((changed) => (changed.length > 0 ? [row] : []))),
            ),
          { concurrency: 1 },
        );
        const back = yield* Effect.forEach(
          found,
          (row) =>
            sql`
              UPDATE backup SET state = 'done' WHERE id = ${row.id} AND state = 'missing'
              RETURNING id
            `.pipe(Effect.map((changed) => (changed.length > 0 ? [row] : []))),
          { concurrency: 1 },
        );
        const events = [
          ...Arr.map(Arr.flatten(lost), (row) =>
            backupChanged(row.project_id, row.id, "missing", row.size_bytes, now),
          ),
          ...Arr.map(Arr.flatten(back), (row) =>
            backupChanged(row.project_id, row.id, "done", row.size_bytes, now),
          ),
        ];
        return {
          result: {
            missing: Arr.map(Arr.flatten(lost), (row) => row.id),
            found: Arr.map(Arr.flatten(back), (row) => row.id),
          },
          events,
        };
      }),
    );
  }).pipe(Effect.withSpan("Backups.checkArchives"));

  return Backups.of({
    list,
    get,
    restoreChecks,
    delete: remove,
    download,
    backup,
    scheduled,
    expireFailed,
    restore,
    settle,
    finishDeletions,
    checkArchives,
  });
});

/** Requires the operation runner, whose registry must include the backup steps. */
export const layer = (options: Options) => Layer.effect(Backups, make(options));
