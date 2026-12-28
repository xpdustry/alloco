import { Access, Bytes, Catalog, Ids, Retention } from "@alloco/contract";
import { Host } from "@alloco/runtime/host/Host.ts";
import { HOST_ROOT_GID, HOST_ROOT_UID } from "@alloco/runtime/host/Ownership.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import { zstdBound } from "@alloco/worker/Codecs.ts";
import { SCRATCH } from "@alloco/worker/Leftovers.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Alerts from "#ops/Alerts.ts";
import type * as Journal from "#ops/Journal.ts";
import { StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { holdsInstallerScratch } from "#recipes/RecipeRevisions.ts";
import * as DiskRoom from "#storage/DiskRoom.ts";
import { archiveOf } from "#storage/ManagedFilePlacement.ts";
import type * as QuietVolume from "#storage/QuietVolume.ts";
import { type VolumeRecord, affectedMountersOf, writersOf } from "#storage/VolumeRows.ts";
import { Volumes } from "#storage/Volumes.ts";
import { VolumeWrites } from "#storage/VolumeWrites.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";
import * as GracefulStop from "#units/GracefulStop.ts";
import * as VolumeMounters from "#units/VolumeMounters.ts";

import * as Archive from "./Archive.ts";
import { Backup, into, type CopySource, type Measured } from "./BackupMachines.ts";
import { fetchPolicy } from "./BackupPolicies.ts";
import { backupChanged, takeCaptureSeq } from "./BackupRecords.ts";
import {
  type BackupScratch,
  type WorkerOutcome,
  ARCHIVE,
  PRIVATE_DIRECTORY,
  SCRATCH_ROOT,
  SNAPSHOT,
  archiveFailure,
  noRoom,
  packedBytes,
  refuseLost,
} from "./BackupScratch.ts";
import { CopyInput, CopyState, StoreInput, StoreState, specs } from "./BackupStepStates.ts";
import type { resolver } from "./BackupTargets.ts";
import type { RestoreSteps } from "./RestoreSteps.ts";
import type { Destination } from "./store/BackupDestination.ts";
import * as Prune from "./store/BackupRetentionPruner.ts";
import { BackupStore } from "./store/BackupStore.ts";
import { backupsOfPolicy, encodeDestination, readBackup, type deleter } from "./StoredBackups.ts";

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

const EXPORT_KEPT_MS = Retention.EXPORT_KEPT_HOURS * 60 * 60 * 1000;

/** Copies that share the disk make each other's pauses longer. */
export const COPIES_AT_ONCE = 2;

/**
 * Snapshots packed at once on the node. Their servers run meanwhile and want the same CPUs, and a
 * schedule may make many volumes due together.
 */
export const PACKS_AT_ONCE = 2;

/** The largest archive written while a server is paused, where no snapshot can be made. */
const PAUSED_ARCHIVE_BYTES = 256 * Bytes.MiB;

const PAUSED_COPY = Duration.seconds(20);

/**
 * Where a new backup goes; its row keeps the key. The random part keeps it apart from a key that
 * another node sharing the bucket, or this one before a rollback, made for the same IDs.
 */
const objectKeyOf = (volume: Ids.VolumeId, backup: Ids.BackupId) =>
  Effect.map(Ids.nonce, (nonce) => `${volume}/${backup}.${nonce}.tar.zst`);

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
    reason: "The copy took too long",
    rest: [
      "The server runs again, without a backup. Stop it and back it up then, or delete files it does not need.",
    ],
  }),
);

type Begun = Exclude<typeof CopyState.Type, { _tag: "copied" }>;

interface BackupCopyStepsDependencies {
  readonly scratchRoot: string;
  readonly backupsDir: string;
  readonly resolve: Effect.Success<typeof resolver>;
  readonly deleteBackup: Effect.Success<typeof deleter>["remove"];
  readonly scratch: BackupScratch;
  readonly writers: Effect.Success<typeof VolumeMounters.make>;
  readonly putBack: RestoreSteps["putBack"];
}

export const makeBackupCopySteps = Effect.fnUntraced(function* ({
  scratchRoot,
  backupsDir,
  resolve,
  deleteBackup,
  scratch: { prepared, unitsOf, discardAbandonedScratch },
  writers,
  putBack,
}: BackupCopyStepsDependencies) {
  const volumes = yield* Volumes;
  const room = yield* DiskRoom.DiskRoom;
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const writes = yield* VolumeWrites;
  const store = yield* BackupStore;
  const graceful = yield* GracefulStop.make;
  const copies = yield* Semaphore.make(COPIES_AT_ONCE);
  const packs = yield* Semaphore.make(PACKS_AT_ONCE);

  const scratch: Destination = { kind: "local", root: scratchRoot };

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
    saving: Extract<Begun, { _tag: "saving" }>,
    pauses: boolean,
    checkpoint: StepDefinitions.Checkpoint<typeof CopyState.Type>,
  ) {
    const [{ exclude, managedFiles }, scratchHeld] = yield* readDb.read(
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
        ? `The node needs ${Bytes.format(packedBytes(walkedBytes, heldNow))} free. Free up space, or stop the server and try again.`
        : `The server would freeze while ${Bytes.format(walkedBytes)} is copied. Stop the server and try again.`;
      return yield* StepRefused.make({ reason: `Could not make ${copy.what}`, rest: [why] });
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
      unsaved: saving.unsaved,
      exclude,
      leaveOut: scratchHeld ? [SCRATCH] : [],
      managedFiles,
    };
    const state = yield* into(Backup, saving, { _tag: "Measured", measured }, "measured");
    yield* checkpoint.write(state);
    return state;
  });

  /**
   * Asks each writer that has a process to save, and each one left `unsaved` by an earlier try of
   * this operation, whatever became of it. Returns those that did not confirm, and notes why.
   */
  const saveAll = Effect.fn("BackupSteps.saveAll")(function* (
    context: StepDefinitions.StepContext,
    units: Iterable<Ids.UnitId>,
    begun: Begun,
    checkpoint: StepDefinitions.Checkpoint<typeof CopyState.Type>,
  ) {
    const unsaved = begun._tag === "saving" ? begun.unsaved : begun.measured.unsaved;
    const found = yield* Effect.forEach(
      units,
      (unit) => Effect.map(writers.runtimeOf(unit), (runtime) => ({ unit, runtime })),
      { concurrency: 1 },
    );
    const asked = Arr.filter(
      found,
      ({ unit, runtime }) => runtime.state !== "stopped" || unsaved.includes(unit),
    );
    if (begun._tag === "saving" && asked.length > 0) {
      // Before anyone is asked: a reboot meanwhile leaves no process to ask again.
      const pending = Arr.map(asked, ({ unit }) => unit);
      const state = yield* into(Backup, begun, { _tag: "Asked", unsaved: pending }, "saving");
      yield* checkpoint.write(state);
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
    begun: Begun,
    pauses: boolean,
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
    const state =
      begun._tag === "measured"
        ? begun
        : yield* measure(copy, volume, source, directory, begun, pauses, checkpoint);
    const { measured } = state;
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
    return { request, state };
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
    saved: Begun,
    checkpoint: StepDefinitions.Checkpoint<typeof CopyState.Type>,
  ) {
    const left = yield* VolumeMounters.recordedOn(readDb, context);
    if (left.length > 0) {
      yield* writers.resumeAll(context.operationId, left);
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
      if (copy.stopsReaders) {
        const made = yield* prepareCopy(copy, volume, target, saved, false, checkpoint);
        return yield* writers.whileQuiet(
          context,
          [target],
          { allowed, record: false, how: "restore", reason: Catalog.STOPPED_FOR_RESTORE },
          readLogs(made),
        );
      }
      const running = yield* writers.survey(context, [target], { allowed, how: "backup" });
      const pauses = running.length > 0;
      const resume = yield* into(
        Backup,
        saved,
        { _tag: "Surveyed", running: pauses },
        "saving",
        "measured",
      );
      if (resume._tag === "saving") yield* context.discardWorker;
      const unsaved = yield* saveAll(context, allowed, resume, checkpoint);
      // The operation's lock refuses new direct writes: this waits for the ones before it.
      yield* writes.exclusive(volume.id, Effect.void);
      const begun =
        resume._tag === "saving"
          ? { ...resume, unsaved }
          : { ...resume, measured: { ...resume.measured, unsaved } };
      const made = yield* prepareCopy(copy, volume, target, begun, pauses, checkpoint);
      if (pauses) return yield* pausing(made, running);
      const reading = Effect.tap(readLogs(made), () =>
        writers.requireQuiet(context, [target], allowed),
      );
      // A safety copy's servers are stopped already: it takes no other backup's place.
      return yield* copy.safety ? reading : copies.withPermits(1)(reading);
    });
    const { state, ran } = yield* attempt.pipe(
      Effect.scoped,
      Effect.catchTags({
        VolumeLost: refuseLost,
        WorkerFailed: (failed) =>
          Effect.fail(archiveFailure(failed, "the volume's backup", "backup")),
        WorkerDiskCapReached: (full) =>
          Effect.fail(archiveFailure(full, "the volume's backup", "backup")),
      }),
    );
    const { tarBytes, heldBytes } = state.measured;
    const snapshotted = Option.exists(
      AllocoWorker.resultOf(ran.logs),
      (result) => result.status === "ok" && result.snapshotted === true,
    );
    const snapshot =
      snapshotted && heldBytes !== null ? Option.some({ tarBytes, heldBytes }) : Option.none();
    return { volume, state, snapshot };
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
    const saved = yield* Effect.map(checkpoint.read, Option.getOrUndefined);
    if (saved?._tag === "copied") return;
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
      saved ?? { _tag: "saving", unsaved: [] },
      checkpoint,
    );
    const { volume, state, snapshot } = yield* copying;
    const { measured } = state;
    // The copy takes its place in the order here, with the locks it lets go: a slow upload after
    // it can never land as newer than a copy taken since.
    yield* checkpoint.commit(
      Effect.gen(function* () {
        const seq = yield* takeCaptureSeq;
        const capturedAt = yield* Clock.currentTimeMillis;
        const source: CopySource = {
          id: volume.id,
          name: volume.name,
          projectId: volume.projectId,
          organisationId: volume.organisationId,
          managedFiles: measured.managedFiles,
          unsaved: measured.unsaved.length > 0,
          seq,
          capturedAt,
          ...Option.match(snapshot, {
            onNone: () => ({}),
            onSome: (taken) => ({ snapshot: { ...taken, workerImage: input.workerImage } }),
          }),
        };
        return {
          result: undefined,
          checkpoint: yield* into(Backup, state, { _tag: "Copied", source }, "copied"),
          releasesLocks: !safety,
        };
      }),
    );
  });

  const copy = StepDefinitions.define(specs.copy, {
    run: (context, input, checkpoint) => runCopyStep(context, input, checkpoint),
    failed: backupFailed,
    cleanupContext: (context) => writers.resumeAll(context.operationId, context.writers),
    cleanup: (context, input) =>
      Effect.andThen(putBack(context, input), discardAbandonedScratch(context, input)),
  });

  const insertRunning = Effect.fn("BackupSteps.insertRunning")(function* (
    context: StepDefinitions.StepContext,
    input: typeof StoreInput.Type,
    volume: CopySource,
    key: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const destination = yield* Effect.orDie(encodeDestination(input.destination));
    const expiresAt = input.kind === "export" ? volume.capturedAt + EXPORT_KEPT_MS : null;
    yield* context.commitStepData(
      WriteSql.use((sql) =>
        Effect.andThen(
          sql`
          INSERT INTO backup
            (id, project_id, backup_policy_id, volume_id, volume_name, destination_json,
              kind, format, object_key, state, managed_files, unsaved, seq, created_at,
              expires_at)
          VALUES (${input.backupId}, ${volume.projectId}, ${input.policyId}, ${volume.id},
            ${volume.name}, ${destination}, ${input.kind}, 'tar.zst',
            ${key}, 'running', ${volume.managedFiles ? 1 : 0}, ${volume.unsaved === true ? 1 : 0},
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
    checkpoint: StepDefinitions.Checkpoint<typeof StoreState.Type>,
    volume: CopySource,
    input: typeof StoreInput.Type,
    written: { readonly bytes: number; readonly sha256: string } | null,
  ) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      checkpoint.commit(
        Effect.gen(function* () {
          const sql = yield* WriteSql;
          const backup = input.backupId;
          const subject = `volume:${volume.id}`;
          const exported = input.kind === "export";
          const expiresAt = exported ? now + EXPORT_KEPT_MS : null;
          const state = Archive.finished(written !== null);
          const size =
            written === null
              ? sql``
              : sql`size_bytes = ${written.bytes}, sha256 = ${written.sha256},`;
          yield* sql`
            UPDATE backup SET state = ${state}, ${size} finished_at = ${now}, expires_at = ${expiresAt}
            WHERE id = ${backup}
          `;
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
            checkpoint: written === null ? undefined : { phase: "done" as const },
            events: [
              yield* backupChanged(volume.projectId, backup, state, written?.bytes ?? null, now),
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
    context: StepDefinitions.StepContext,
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
      unsaved: row.unsaved === 1,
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
    context: StepDefinitions.StepContext,
    input: typeof StoreInput.Type,
    snapshot: NonNullable<CopySource["snapshot"]>,
    checkpoint: StepDefinitions.Checkpoint<typeof StoreState.Type>,
  ) {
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

  const packAndUpload = Effect.fn("BackupSteps.packAndUpload")(function* (
    context: StepDefinitions.StepContext,
    input: typeof StoreInput.Type,
    volume: CopySource,
    key: string,
    state: "checking" | "packing" | "packed",
    checkpoint: StepDefinitions.Checkpoint<typeof StoreState.Type>,
  ) {
    const archiveKey = `${input.backupId}/${ARCHIVE}`;
    const whole = upload(input, volume, key, archiveKey, store.get(scratch, archiveKey));
    if (state === "packed") return yield* whole;
    const { snapshot } = volume;
    if (snapshot === undefined) return yield* Effect.die("Expected a snapshot to pack");
    // A replacement worker truncates an earlier archive, even on the same attempt after reboot.
    const inspect = Effect.gen(function* () {
      const archive = yield* store.head(scratch, archiveKey);
      const mode = yield* into(
        Backup,
        { _tag: "checking" },
        { _tag: Option.isSome(archive) ? "Present" : "Missing" },
        "packing",
        "streaming",
      );
      return mode._tag;
    });
    const mode = state === "checking" ? yield* inspect : state;
    const packing = pack(context, input, snapshot, checkpoint);
    if (mode === "packing") return yield* Effect.andThen(packing, whole);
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
    context: StepDefinitions.StepContext,
    input: typeof StoreInput.Type,
  ) {
    const state = yield* VolumeMounters.earlierState(readDb, specs.copy, {
      operationId: context.operationId,
      beforeIdx: context.stepIdx,
      matches: (stepInput) => stepInput.backupId === input.backupId,
    });
    if (Option.isNone(state) || state.value._tag !== "copied") {
      return yield* StepFailed.make({ reason: `backup ${input.backupId} was never copied` });
    }
    return state.value;
  });

  const runStore = Effect.fn("BackupSteps.store")(function* (
    context: StepDefinitions.StepContext,
    input: typeof StoreInput.Type,
    checkpoint: StepDefinitions.Checkpoint<typeof StoreState.Type>,
  ) {
    const copied = yield* copiedSource(context, input);
    const volume = copied.source;
    const saved = yield* checkpoint.read;
    const state = yield* into(
      Backup,
      copied,
      {
        _tag: "Inspect",
        phase: Option.isSome(saved) ? saved.value.phase : null,
        local: input.destination.kind === "local",
        retry: context.attempt > 1,
      },
      "done",
      "packed",
      "checking",
      "packing",
    );
    if (state._tag === "done" && input.kind === "safety") {
      const row = yield* readDb.read(readBackup(input.backupId));
      if (Option.isNone(row) || row.value.state !== "done" || row.value.sha256 === null) {
        return yield* StepFailed.make({
          reason: "The safety backup is missing. Check backup storage and try again.",
        });
      }
    }
    if (state._tag !== "done") {
      // A retry keeps the key its first attempt recorded.
      const existing = yield* readDb.read(readBackup(input.backupId));
      const key = Option.isSome(existing)
        ? existing.value.object_key
        : yield* objectKeyOf(volume.id, input.backupId);
      yield* insertRunning(context, input, volume, key);
      const written = yield* packAndUpload(
        context,
        input,
        volume,
        key,
        state._tag,
        checkpoint,
      ).pipe(
        // Interrupted, the step runs again after a restart. Anything else ends it, a defect too.
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.void : finish(checkpoint, volume, input, null),
        ),
      );
      yield* finish(checkpoint, volume, input, written);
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

  const storeStep = StepDefinitions.define(specs.store, {
    run: (context, input, checkpoint) => runStore(context, input, checkpoint),
    cleanup: (context, input) =>
      Effect.andThen(putBack(context, input), discardAbandonedScratch(context, input)),
  });

  return { copy, storeStep };
});
