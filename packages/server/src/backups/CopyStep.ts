import { Access, Ids } from "@alloco/contract";
import { Host } from "@alloco/runtime/host/Host.ts";
import { HOST_ROOT_UID, HOST_ROOT_GID } from "@alloco/runtime/host/Ownership.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import { zstdBound } from "@alloco/worker/Codecs.ts";
import { SCRATCH } from "@alloco/worker/Leftovers.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Alerts from "#ops/AlertService.ts";
import * as Locks from "#ops/Locks.ts";
import { StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { holdsInstallerScratch } from "#recipes/RecipeRevisions.ts";
import * as DiskRoom from "#storage/DiskRoom.ts";
import { archiveOf } from "#storage/ManagedPlaces.ts";
import { type VolumeRecord, affectedMountersOf, writersOf } from "#storage/VolumeRows.ts";
import { Volumes } from "#storage/VolumeService.ts";
import { VolumeWrites } from "#storage/VolumeWrites.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import * as VolumeMounters from "#units/VolumeMounters.ts";

import { takeCaptureSeq } from "./BackupRecords.ts";
import {
  ARCHIVE,
  SNAPSHOT,
  packedBytes,
  SCRATCH_ROOT,
  PRIVATE_DIRECTORY,
  noRoom,
  archiveFailure,
  refuseLost,
  type BackupScratch,
} from "./BackupScratch.ts";
import { CopyInput, CopyState, type Measured, type CopySource, specs } from "./BackupStepStates.ts";
import type { RestoreMounters } from "./RestoreMounters.ts";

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

const FailedVolumeRow = Schema.Struct({ name: Schema.String, project_id: Ids.ProjectId });

/**
 * A standalone backup that ended `failed`, in whichever step, raises its volume's
 * `backup_failed` alert, scheduled or asked for: the alert is about the volume, for everyone who
 * reads its project, and outlives any server that mounts it. A restore's safety copy does not: the
 * restore's own operation says it failed. Nor does an export, which is a copy for download, not a
 * backup of record.
 */
const backupFailed = Effect.fn("BackupSteps.backupFailed")(function* (
  ending: StepDefinitions.Ending,
  input: typeof CopyInput.Type,
) {
  const { volumeId, kind } = input;
  if (kind === "safety" || kind === "export") return [];
  const sql = yield* ReadSql;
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

/**
 * The copy job for a volume, excluding the paths `archiveOf` leaves out, and the volume-root
 * scratch of a recipe installer that installs into it.
 *
 * The contained worker's `backup` (`@alloco/worker/Volume.ts`) walks the read-only mounted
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

interface CopyStepDependencies {
  readonly scratchRoot: string;
  readonly prepared: BackupScratch["prepared"];
  readonly writers: Effect.Success<typeof VolumeMounters.make>;
  readonly unitsOf: BackupScratch["unitsOf"];
  readonly resumeAll: Effect.Success<typeof VolumeMounters.make>["resumeAll"];
  readonly discardAbandonedScratch: BackupScratch["discardAbandonedScratch"];
  readonly putBackUnreplaced: RestoreMounters["putBackUnreplaced"];
}

export const makeCopyStep = Effect.fnUntraced(function* ({
  scratchRoot,
  prepared,
  writers,
  unitsOf,
  resumeAll,
  discardAbandonedScratch,
  putBackUnreplaced,
}: CopyStepDependencies) {
  const volumes = yield* Volumes;
  const room = yield* DiskRoom.DiskRoom;
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const writes = yield* VolumeWrites;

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
    checkpoint: StepDefinitions.Checkpoint<typeof CopyState.Type>,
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
    context: StepDefinitions.StepContext,
    copy: CopyJob,
    volume: VolumeRecord,
    engineVolume: string,
    checkpoint: StepDefinitions.Checkpoint<typeof CopyState.Type>,
  ) {
    const directory = `${scratchRoot}/${copy.directory}`;
    yield* host.ensureVolumeDir(scratchRoot, {
      uid: HOST_ROOT_UID,
      gid: HOST_ROOT_GID,
      mode: SCRATCH_ROOT,
    });
    yield* host.ensureVolumeDir(directory, {
      uid: HOST_ROOT_UID,
      gid: HOST_ROOT_GID,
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
      (result) => result.status === "ok" && result.snapshotted === true,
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
    context: StepDefinitions.StepContext,
    volumeId: Ids.VolumeId,
    reason: string,
    copy: CopyJob,
    checkpoint: StepDefinitions.Checkpoint<typeof CopyState.Type>,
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
    context: StepDefinitions.StepContext,
    input: typeof CopyInput.Type,
    checkpoint: StepDefinitions.Checkpoint<typeof CopyState.Type>,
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

  const copy = StepDefinitions.define(specs.copy, {
    run: (context, input, checkpoint) => runCopyStep(context, input, checkpoint),
    failed: backupFailed,
    cleanupContext: (context) => resumeAll(context.operationId, context.writers),
    cleanup: (context, input) =>
      discardAbandonedScratch(context, input).pipe(
        Effect.andThen(putBackUnreplaced(context, input)),
      ),
  });

  return { copy };
});
