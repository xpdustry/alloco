import { Access, Bytes, Ids } from "@alloco/contract";
import { Host } from "@alloco/runtime/host/Host.ts";
import { HOST_ROOT_UID, HOST_ROOT_GID } from "@alloco/runtime/host/Ownership.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import { zstdBound } from "@alloco/worker/Codecs.ts";
import { SCRATCH } from "@alloco/worker/Leftovers.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as Alerts from "#ops/AlertService.ts";
import type * as Journal from "#ops/Journal.ts";
import * as Locks from "#ops/Locks.ts";
import { StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { holdsInstallerScratch } from "#recipes/RecipeRevisions.ts";
import * as DiskRoom from "#storage/DiskRoom.ts";
import { archiveOf } from "#storage/ManagedPlaces.ts";
import type * as QuietVolume from "#storage/QuietVolume.ts";
import { type VolumeRecord, affectedMountersOf, writersOf } from "#storage/VolumeRows.ts";
import { Volumes } from "#storage/VolumeService.ts";
import { VolumeWrites } from "#storage/VolumeWrites.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import * as GracefulStop from "#units/GracefulStop.ts";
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
 * The contained worker's `backup` (`@alloco/worker/VolumeArchiveJobs.ts`) runs as root with only
 * `DAC_READ_SEARCH`, so it can read a `0700` entry owned by another uid (or left to root by a
 * failed shared restore). The safety backup before a restore therefore never depends on what the
 * volume's servers or a half-done restore did to file modes.
 */
const copyJob = ({ exclude, leaveOut, heldBytes, pauses }: Measured, maxBytes: number) =>
  AllocoWorker.commandOf("backup", {
    volume: "/v",
    archive: `/out/${ARCHIVE}`,
    exclude,
    leaveOut,
    maxBytes,
    maxReadBytes: pauses ? PAUSED_ARCHIVE_BYTES : null,
    snapshot: heldBytes === null ? null : `/out/${SNAPSHOT}`,
  });

/** Copies that share the disk make each other's pauses longer. */
export const COPIES_AT_ONCE = 2;

/** The largest archive written while a server is paused, where no snapshot can be made. */
const PAUSED_ARCHIVE_BYTES = 256 * Bytes.MiB;

const PAUSED_COPY = Duration.seconds(20);

/**
 * How much a volume may grow between its measurement and its copy, while its servers run: half of
 * the room `spare` past the backup, so that another backup still fits, shared by its `parts`.
 */
const growthOf = (walkedBytes: number, spare: number, parts: 1 | 2) =>
  Math.min(
    Math.max(64 * Bytes.MiB, Math.ceil(walkedBytes / 16)),
    Math.max(0, Math.floor(spare / 2 / parts)),
  );

const tookTooLong = Effect.fail(
  StepRefused.make({
    reason:
      "The volume's backup was ended because it took too long to copy while its server was paused. The server runs again. Stop it and back up the volume then: that copy has no such limit. If every backup ends like this, the volume probably has several hundred thousand files. Delete those the server does not need, or move them to a volume without a backup policy.",
  }),
);

interface Taken {
  readonly pauses: boolean;
  readonly unsaved: Measured["unsaved"];
}

interface CopyStepDependencies {
  readonly scratchRoot: string;
  readonly prepared: BackupScratch["prepared"];
  readonly writers: Effect.Success<typeof VolumeMounters.make>;
  readonly unitsOf: BackupScratch["unitsOf"];
  readonly resumeAll: Effect.Success<typeof VolumeMounters.make>["resumeAll"];
  readonly discardAbandonedScratch: BackupScratch["discardAbandonedScratch"];
  readonly putBack: RestoreMounters["putBack"];
}

export const makeCopyStep = Effect.fnUntraced(function* ({
  scratchRoot,
  prepared,
  writers,
  unitsOf,
  resumeAll,
  discardAbandonedScratch,
  putBack,
}: CopyStepDependencies) {
  const volumes = yield* Volumes;
  const room = yield* DiskRoom.DiskRoom;
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const writes = yield* VolumeWrites;
  const graceful = yield* GracefulStop.make;
  const copies = yield* Semaphore.make(COPIES_AT_ONCE);

  /** The most disk a snapshot of the volume as it is now can hold: small files fill whole blocks. */
  const snapshotBytes = Effect.fn("BackupSteps.snapshotBytes")(function* (
    volumeId: Ids.VolumeId,
    walkedBytes: number,
  ) {
    const usage = yield* volumes
      .measureUsage(volumeId)
      .pipe(
        Effect.mapError((error) =>
          StepFailed.make({ reason: `Could not measure the volume's usage: ${error.message}` }),
        ),
      );
    return Math.max(walkedBytes, usage.bytesUsed);
  });

  const measure = Effect.fn("BackupSteps.measure")(function* (
    copy: CopyJob,
    volume: VolumeRecord,
    source: QuietVolume.Target,
    directory: string,
    { pauses, unsaved }: Taken,
    checkpoint: StepDefinitions.Checkpoint<typeof CopyState.Type>,
  ) {
    const [{ exclude, managedFiles }, scratch] = yield* readDb.read(
      Effect.all([archiveOf(volume.id, copy.use), holdsInstallerScratch(volume.id)], {
        concurrency: 1,
      }),
    );
    const walkedBytes = yield* volumes.measureArchive(volume.id).pipe(
      Effect.catchTags({
        VolumeUnmeasurable: (refusal) => Effect.fail(StepRefused.make({ reason: refusal.message })),
      }),
      Effect.mapError((error) =>
        error._tag === "StepRefused"
          ? error
          : StepFailed.make({ reason: `Could not measure the volume's size: ${error.message}` }),
      ),
    );
    const freeBytes = yield* room.room;
    const spare = freeBytes - zstdBound(walkedBytes);
    // A safety copy's servers are stopped already: a snapshot would spare them nothing.
    const clones = !copy.safety && (yield* host.canClone(source.directory, directory));
    const heldNow = clones ? yield* snapshotBytes(volume.id, walkedBytes) : 0;
    const spareBeside = freeBytes - packedBytes(walkedBytes, heldNow);
    const snapshots = clones && spareBeside >= 0;
    if (pauses && !snapshots && walkedBytes > PAUSED_ARCHIVE_BYTES && spare >= 0) {
      const why = clones
        ? `it needs ${Bytes.format(packedBytes(walkedBytes, heldNow))} of free space on the node for a snapshot. Free up that much, or stop the server and back it up then.`
        : `the node's disk cannot make instant snapshots, so a server using the volume would freeze while ${Bytes.format(walkedBytes)} is copied. Stop the server and back it up then.`;
      return yield* StepRefused.make({ reason: `Could not make ${copy.what}: ${why}` });
    }
    const growth = copy.safety
      ? 0
      : snapshots
        ? growthOf(walkedBytes, spareBeside, 2)
        : growthOf(walkedBytes, spare, 1);
    const measured: Measured = {
      tarBytes: walkedBytes + growth,
      heldBytes: snapshots ? heldNow + growth : null,
      pauses,
      unsaved,
      exclude,
      leaveOut: scratch ? [SCRATCH] : [],
      managedFiles,
    };
    yield* checkpoint.write({ phase: "measured", measured });
    return measured;
  });

  /**
   * Asks each writer that has a process to save, and each one left `unsaved` by an earlier try of
   * this operation, whatever became of it. Returns those that did not confirm, and notes why.
   */
  const saveAll = Effect.fn("BackupSteps.saveAll")(function* (
    context: StepDefinitions.StepContext,
    units: Iterable<Ids.UnitId>,
    unsaved: Measured["unsaved"],
    checkpoint: StepDefinitions.Checkpoint<typeof CopyState.Type> | null,
  ) {
    const found = yield* Effect.forEach(
      units,
      (unit) => Effect.map(writers.runtimeOf(unit), (runtime) => ({ unit, runtime })),
      { concurrency: 1 },
    );
    const asked = Arr.filter(
      found,
      ({ unit, runtime }) => runtime.state !== "stopped" || unsaved.includes(unit),
    );
    if (checkpoint !== null && asked.length > 0) {
      // Before anyone is asked: a reboot meanwhile leaves no process to ask again.
      const pending = Arr.map(asked, ({ unit }) => unit);
      yield* checkpoint.write({ phase: "saving", unsaved: pending });
    }
    const answers = yield* Effect.forEach(
      asked,
      ({ unit, runtime }) =>
        Effect.map(graceful.saveForBackup(unit, runtime), (why) => ({ unit, why })),
      { concurrency: "unbounded" },
    );
    const notes = Arr.getSomes(Arr.map(answers, ({ why }) => why));
    yield* context.note(notes.length === 0 ? null : Arr.join(notes, "\n"));
    return Arr.flatMap(answers, ({ unit, why }) => (Option.isSome(why) ? [unit] : []));
  });

  const prepareCopy = Effect.fn("BackupSteps.prepareCopy")(function* (
    copy: CopyJob,
    volume: VolumeRecord,
    source: QuietVolume.Target,
    begun: Measured | Taken,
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
    const measured =
      "tarBytes" in begun
        ? begun
        : yield* measure(copy, volume, source, directory, begun, checkpoint);
    const claim = zstdBound(measured.tarBytes);
    yield* room
      .admit(copy.what, [{ path: scratchRoot, bytes: claim }])
      .pipe(Effect.catchTags({ NoDiskRoom: noRoom }));
    const request: StepDefinitions.StepWorkerRequest = {
      kind: "backup-copy",
      image: copy.workerImage,
      entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
      command: copyJob(measured, claim),
      mounts: [
        { type: "volume", name: source.engineVolume, target: "/v", readOnly: true },
        { type: "folder", source: directory, target: "/out" },
      ],
      limits: AllocoWorker.COPY_LIMITS,
      volume: volume.id,
    };
    return { request, measured };
  });

  /**
   * Copies the volume with its mounters quiet. A restore's safety copy stops every mounter and
   * leaves them stopped for `replace`; any other copy only pauses the writers that run (readers
   * keep running). A copy cut short while it paused servers is made again, whatever became of its
   * worker: nobody saw whether they stayed paused until it ended.
   */
  const quietCopy = Effect.fn("BackupSteps.quietCopy")(function* (
    context: StepDefinitions.StepContext,
    volumeId: Ids.VolumeId,
    copy: CopyJob,
    checkpoint: StepDefinitions.Checkpoint<typeof CopyState.Type>,
  ) {
    const left = yield* VolumeMounters.recordedOn(readDb, context);
    if (left.length > 0) {
      yield* resumeAll(context.operationId, left);
      yield* context.recordWriterStates([]);
    }
    const { volume, target } = yield* prepared(volumeId);
    const mounters = yield* readDb.read(
      copy.stopsReaders ? affectedMountersOf(volume.id) : writersOf(volume.id),
    );
    const allowed = unitsOf(mounters);
    const readLogs = (made: Effect.Success<ReturnType<typeof prepareCopy>>) =>
      Effect.map(context.runWorker(made.request), (ran) => ({ ...made, ran }));

    const pausing = Effect.fnUntraced(function* (
      made: Effect.Success<ReturnType<typeof prepareCopy>>,
      running: ReadonlyArray<Journal.WriterState>,
    ) {
      const worker = yield* context.createWorker(made.request);
      const ended = yield* writers
        .runPaused(context, [target], { allowed, writers: running, worker, atMost: PAUSED_COPY })
        .pipe(copies.withPermits(1));
      if (Option.isNone(ended)) return yield* tookTooLong;
      yield* context.recordWriterStates([]);
      return yield* readLogs(made);
    });

    const attempt = Effect.gen(function* () {
      const saved = yield* checkpoint.read;
      const kept = Option.flatMap(saved, (state) =>
        state.phase === "measured" ? Option.some(state.measured) : Option.none<Measured>(),
      );
      if (copy.stopsReaders) {
        const begun = Option.getOrElse(kept, () => ({ pauses: false, unsaved: [] }));
        const made = yield* prepareCopy(copy, volume, target, begun, checkpoint);
        return yield* writers.whileQuiet(
          context,
          [target],
          { allowed, record: false, how: "restore", reason: "Stopped for a restore." },
          readLogs(made),
        );
      }
      const running = yield* writers.survey(context, [target], { allowed, how: "backup" });
      const goesOn = Option.filter(kept, (found) => !found.pauses && running.length === 0);
      if (Option.isNone(goesOn)) yield* context.discardWorker;
      const before = Option.match(saved, {
        onNone: () => [],
        onSome: (state) =>
          state.phase === "saving"
            ? state.unsaved
            : state.phase === "measured"
              ? state.measured.unsaved
              : [],
      });
      const unsaved = yield* saveAll(
        context,
        allowed,
        before,
        Option.isSome(goesOn) ? null : checkpoint,
      );
      // The operation's lock refuses new direct writes: this waits for the ones before it.
      yield* writes.exclusive(volume.id, Effect.void);
      const begun = Option.match(goesOn, {
        onNone: () => ({ pauses: running.length > 0, unsaved }),
        onSome: (found) => ({ ...found, unsaved }),
      });
      const made = yield* prepareCopy(copy, volume, target, begun, checkpoint);
      if (running.length > 0) return yield* pausing(made, running);
      const reading = Effect.tap(readLogs(made), () =>
        writers.requireQuiet(context, [target], allowed),
      );
      // A safety copy's servers are stopped already: it takes no other backup's place.
      return yield* copy.safety ? reading : copies.withPermits(1)(reading);
    });
    const { measured, ran } = yield* attempt.pipe(
      Effect.scoped,
      Effect.catchTags({
        VolumeLost: refuseLost,
        WorkerFailed: (failed) =>
          Effect.fail(archiveFailure(failed, "the volume's backup", "backup")),
        WorkerDiskCapReached: (full) =>
          Effect.fail(archiveFailure(full, "the volume's backup", "backup")),
      }),
    );
    const { managedFiles, unsaved, tarBytes, heldBytes } = measured;
    const snapshotted = Option.exists(
      AllocoWorker.resultOf(ran.logs),
      (result) => result.status === "ok" && result.snapshotted === true,
    );
    const snapshot =
      snapshotted && heldBytes !== null ? Option.some({ tarBytes, heldBytes }) : Option.none();
    return { volume, managedFiles, unsaved: unsaved.length > 0, snapshot };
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
    const copying = quietCopy(
      context,
      input.volumeId,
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
    const { volume, managedFiles, unsaved, snapshot } = yield* copying;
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
          unsaved,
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
      Effect.andThen(putBack(context, input), discardAbandonedScratch(context, input)),
  });

  return { copy };
});
