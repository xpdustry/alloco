import { Catalog, FileMode, Ids } from "@alloco/contract";
import { Host } from "@alloco/runtime/host/Host.ts";
import { HOST_ROOT_GID, HOST_ROOT_UID, diskGid, diskUid } from "@alloco/runtime/host/Ownership.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import type { CheckJob, RestoreJob } from "@alloco/worker/WorkerJobs.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { saidBy, StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import * as DiskRoom from "#storage/DiskRoom.ts";
import { archiveOf } from "#storage/ManagedFilePlacement.ts";
import { ownershipIn } from "#storage/VolumeOwnership.ts";
import {
  type VolumeOwner,
  type VolumeRecord,
  DEFAULT_BLOCK_BYTES,
  affectedMountersOf,
  clearWrite,
  emptyRoomOf,
  fetchVolume,
  recordWrite,
} from "#storage/VolumeRows.ts";
import { VolumeWrites } from "#storage/VolumeWrites.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { UnitReconciler } from "#units/UnitReconciler.ts";
import * as VolumeMounters from "#units/VolumeMounters.ts";

import { into, Restore } from "./BackupMachines.ts";
import { BackupKind, backupChanged } from "./BackupRecords.ts";
import {
  type BackupScratch,
  type WorkerOutcome,
  SCRATCH_ROOT,
  archiveFailure,
  noRoom,
  refuseLost,
} from "./BackupScratch.ts";
import { type Mounter, ReplaceInput, specs } from "./BackupStepStates.ts";
import type { resolver } from "./BackupTargets.ts";
import * as RestoreDecision from "./RestoreDecision.ts";
import { digester } from "./store/BackupDestination.ts";
import { BackupStore } from "./store/BackupStore.ts";
import { readBackup } from "./StoredBackups.ts";

const WantedRow = Schema.Struct({ id: Ids.UnitId, wanted_state: Catalog.WantedState });

const wantedMounters = (volume: Ids.VolumeId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id, wanted_state FROM unit
      WHERE deleted_at IS NULL AND id IN (SELECT unit_id FROM mount WHERE volume_id = ${volume})
      ORDER BY name
    `.pipe(Rows.all(WantedRow)),
  );

const READ_ONLY = FileMode.of({ owner: { r: true } });

/** Where a restore keeps the archive it fetched: either kind, the restore worker tells them apart. */
const RESTORE_ARCHIVE = "restore.archive";

const SizeRow = Schema.Struct({ size_bytes: Schema.NullOr(Schema.Int) });

/**
 * A restore failure that changed nothing: it ends the operation, whose cleanup restores the
 * servers.
 */
const unchanged = (error: { readonly message: string }) =>
  Effect.fail(
    StepRefused.make({
      reason: saidBy(error).reason,
      rest: [...saidBy(error).rest, "Nothing was changed."],
    }),
  );

const changedNothing = (failure: WorkerOutcome) =>
  Option.exists(
    AllocoWorker.resultOf(failure.logs),
    (result) => result.status !== "ok" && result.status !== "stopped" && result.mutated === false,
  );

interface RestoreStepsDependencies {
  readonly scratchRoot: string;
  readonly backupsDir: string;
  readonly resolve: Effect.Success<typeof resolver>;
  readonly scratch: BackupScratch;
  readonly writers: Effect.Success<typeof VolumeMounters.make>;
}

export const makeRestoreSteps = Effect.fnUntraced(function* ({
  scratchRoot,
  backupsDir,
  resolve,
  scratch: { prepared, unitsOf, discardAbandonedScratch },
  writers,
}: RestoreStepsDependencies) {
  const readDb = yield* ReadDb;
  const reconciler = yield* UnitReconciler;
  const room = yield* DiskRoom.DiskRoom;
  const host = yield* Host;
  const store = yield* BackupStore;
  const writes = yield* VolumeWrites;

  /** How a restore quiesces its volume: stop every mounter, readers included, recording none. */
  const restoreQuiet = Effect.fn("BackupSteps.restoreQuiet")(function* (volumeId: Ids.VolumeId) {
    const mounters = yield* readDb.read(affectedMountersOf(volumeId));
    const options: VolumeMounters.QuietOptions = {
      allowed: unitsOf(mounters),
      how: "restore",
      reason: Catalog.STOPPED_FOR_RESTORE,
      record: false,
    };
    return options;
  });

  type Placement = Pick<StepDefinitions.CleanupContext, "operationId" | "holdUnit">;

  const place = Effect.fn("BackupSteps.place")(function* (
    context: Placement,
    mounter: Mounter,
    ending: RestoreDecision.Ending,
  ) {
    const placement = RestoreDecision.placementOf(mounter.state, ending);
    if (placement === "leave") return;
    if (placement === "keepStopped") {
      const hold = yield* context.holdUnit(mounter.unit);
      return yield* reconciler.stopFor(hold, {
        reason: "Kept stopped after a restore.",
        wanted: "stopped",
      });
    }
    const by = { operationId: context.operationId };
    yield* placement === "resume"
      ? reconciler.startAllFor([mounter.unit], by)
      : reconciler.startFor(mounter.unit, by);
    if (placement === "startPaused") {
      const hold = yield* context.holdUnit(mounter.unit);
      yield* reconciler.pauseFor(hold);
    }
  });

  /** A record that cannot be read counts as `writing`: the volume may hold anything. */
  const phaseOf = (where: {
    readonly operationId: Ids.OperationId;
    readonly beforeIdx: number;
    readonly matches: (input: { readonly volumeId: Ids.VolumeId }) => boolean;
  }) =>
    VolumeMounters.earlierState(readDb, specs.replace, where).pipe(
      Effect.map(Option.match({ onNone: () => null, onSome: (found) => found._tag })),
      Effect.catchTags({ StepFailed: () => Effect.succeed("writing" as const) }),
    );

  const placeAll = Effect.fn("BackupSteps.placeAll")(function* (
    context: Placement,
    volumeId: Ids.VolumeId,
    abandoned: boolean,
  ) {
    const { operationId } = context;
    const where = {
      operationId,
      beforeIdx: Number.POSITIVE_INFINITY,
      matches: (input: { readonly volumeId: Ids.VolumeId }) => input.volumeId === volumeId,
    };
    const stopped = yield* VolumeMounters.earlierState(readDb, specs.stop, where);
    if (Option.isNone(stopped)) return;
    const starting = yield* VolumeMounters.earlierStep(readDb, specs.start, where);
    const ending: RestoreDecision.Ending = {
      phase: yield* phaseOf(where),
      keepStopped: Option.exists(starting, ({ input }) => input.keepStopped),
      abandoned,
    };
    yield* Effect.forEach(stopped.value.mounters, (mounter) => place(context, mounter, ending), {
      concurrency: 1,
      discard: true,
    });
  });

  /** Placing a mounter twice is harmless, so every step's cleanup does it. */
  const putBack = (
    context: StepDefinitions.CleanupContext,
    input: { readonly volumeId: Ids.VolumeId },
  ) => (context.reason === "abandon" ? placeAll(context, input.volumeId, true) : Effect.void);

  /**
   * Records every mounter that wants to run, then stops the live ones. A lost volume is refused
   * before anything stops; a mounter the restore may not stop blocks it.
   */
  const stop = StepDefinitions.define(specs.stop, {
    run: Effect.fn("BackupSteps.stop")(function* (context, input, checkpoint) {
      const { target } = yield* prepared(input.volumeId);
      const options = yield* restoreQuiet(input.volumeId);
      const found = yield* writers
        .survey(context, [target], options)
        .pipe(Effect.catchTags({ VolumeLost: refuseLost }));
      const saved = yield* checkpoint.read;
      if (Option.isNone(saved)) {
        const wanted = yield* readDb.read(wantedMounters(input.volumeId));
        const observed = new Map(Arr.map(found, (writer) => [writer.writer, writer.resumeTo]));
        const mounters = Arr.filterMap(wanted, (row) => {
          const state = RestoreDecision.recorded(
            row.wanted_state,
            observed.get(row.id) ?? "stopped",
          );
          return state === null
            ? Result.failVoid
            : Result.succeed<Mounter>({ unit: row.id, state });
        });
        yield* checkpoint.write({ mounters });
      }
      yield* writers.quiesceAll(context.holdUnit, found, options);
    }),
    cleanup: (context, input) => putBack(context, input),
  });

  const start = StepDefinitions.define(specs.start, {
    run: (context, input) => placeAll(context, input.volumeId, false),
    cleanup: putBack,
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
    context: StepDefinitions.StepContext,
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
      uid: diskUid(owner.uid),
      gid: diskGid(owner.gid),
      maxBytes: row.size_bytes ?? Number.MAX_SAFE_INTEGER,
    });
    const fetched = digest.finish();
    if (
      fetched.sha256 !== row.sha256 ||
      (row.size_bytes !== null && fetched.bytes !== row.size_bytes)
    ) {
      yield* host.removeTree(directory);
      return yield* StepFailed.make({
        reason: `backup ${input.backupId} no longer matches what was recorded. Choose another backup.`,
      });
    }
  }, Effect.scoped);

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
          : { ownerUid: owner.uid, shareGid: ownershipIn(volume, owner).container.gid },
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
    const request: StepDefinitions.StepWorkerRequest = {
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
  const check = StepDefinitions.define(specs.check, {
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
    cleanup: (context, input) => discardAbandonedScratch(context, input),
  });

  /** Checks that ownership and quota project match the allocation; otherwise the restore failed. */
  const verifyVolume = Effect.fn("BackupSteps.verifyVolume")(function* (volumeId: Ids.VolumeId) {
    const { owner, allocation } = yield* prepared(volumeId);
    const root = yield* host.statRoot(allocation.directory);
    const uid = diskUid(owner.uid);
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
    const { shared } = ownershipIn(volume, owner);
    const request: StepDefinitions.StepWorkerRequest = {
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
  const replace = StepDefinitions.define(specs.replace, {
    destructive: true,
    run: Effect.fn("BackupSteps.replace")(function* (context, input, checkpoint) {
      const directory = `${scratchRoot}/${context.operationId}`;
      const progress = Effect.map(
        checkpoint.read,
        Option.getOrElse(() => ({ _tag: "fetching" }) as const),
      );
      const saved = yield* progress;
      if (saved._tag === "replaced") return yield* host.removeTree(directory);
      const replacing = Effect.gen(function* () {
        const found = yield* prepared(input.volumeId);
        const { volume, owner, target } = found;
        const quiet = yield* restoreQuiet(input.volumeId);
        // Refuse before anything is replaced: never restore a lost volume into a fresh one.
        yield* writers
          .survey(context, [target], quiet)
          .pipe(Effect.catchTags({ VolumeLost: refuseLost }));
        let ready = saved;
        if (ready._tag === "fetching") {
          const kept = yield* staged(directory);
          if (!kept) yield* fetch(context, input, volume, owner);
          ready = yield* into(Restore, ready, { _tag: "Ready" }, "fetched");
          yield* checkpoint.write(ready);
        }
        const row = yield* finished(input.backupId);
        const request = yield* restoreWorker(found, directory, row, input.workerImage);
        const writing = yield* writers.whileQuiet(
          context,
          [target],
          quiet,
          writes.exclusive(
            volume.id,
            Effect.gen(function* () {
              const returned = yield* writers.survey(context, [target], quiet);
              if (returned.length > 0) {
                return yield* StepFailed.make({
                  reason:
                    ready._tag === "writing"
                      ? "A server mounted the volume again before the restore could finish."
                      : "A server mounted the volume again before the restore could start.",
                });
              }
              yield* context.createWorker(request);
              // A created worker cannot write until the marker and its phase commit together.
              const writing = yield* into(
                Restore,
                ready,
                { _tag: "Created", attempt: context.attempt },
                "writing",
              );
              yield* checkpoint.commit(
                Effect.gen(function* () {
                  const { result, events } = yield* recordWrite(volume, context.operationId);
                  const marker = result.incomplete;
                  if (
                    volume.incomplete === undefined &&
                    marker !== undefined &&
                    marker.safety !== null &&
                    !marker.available
                  ) {
                    return yield* StepFailed.make({
                      reason: "The safety backup is missing. Check backup storage and try again.",
                    });
                  }
                  return { events, result: undefined, checkpoint: writing };
                }),
              );
              yield* context.runWorker(request);
              yield* verifyVolume(input.volumeId);
              return writing;
            }),
          ),
        );
        // Record the write before its archive goes: a retry after a failed commit would run
        // the worker without it, and blame the volume for an archive it could not open.
        yield* checkpoint.commit(
          Effect.gen(function* () {
            const replaced = yield* into(Restore, writing, { _tag: "Verified" }, "replaced");
            const { events: completed } = yield* clearWrite(volume);
            const sql = yield* WriteSql;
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
            return {
              result: undefined,
              events: [...completed, ...events],
              checkpoint: replaced,
            };
          }),
        );
      });
      // A restore that ends having changed nothing needs its archive no more.
      const ended = (error: { readonly message: string }) =>
        host.removeTree(directory).pipe(Effect.andThen(unchanged(error)));
      const outcome = yield* Effect.result(replacing);
      if (outcome._tag === "Success") return yield* host.removeTree(directory);
      const { failure } = outcome;
      const state = yield* progress;
      const worker =
        failure._tag === "WorkerFailed" || failure._tag === "WorkerDiskCapReached"
          ? failure
          : undefined;
      const error =
        worker === undefined ? failure : archiveFailure(worker, "The restore", "restore");
      if (state._tag === "replaced") return yield* host.removeTree(directory);
      const next = yield* into(
        Restore,
        state,
        {
          _tag: "Failed",
          attempt: context.attempt,
          unchanged: worker !== undefined && changedNothing(worker),
        },
        "refused",
        "fetched",
        "writing",
      );
      if (next._tag === "refused") return yield* ended(error);
      if (next._tag === "writing") {
        const { incomplete } = yield* readDb.read(fetchVolume(input.volumeId));
        const kept = incomplete?.available === true;
        const { reason, rest } = saidBy(error);
        const more = [
          "Some files may already be replaced. The restore did not finish.",
          ...(kept ? [`Safety backup: ${incomplete.safety}`] : []),
        ];
        return yield* StepFailed.make({ reason, rest: [...rest, ...more] });
      }
      yield* checkpoint.commit(
        Effect.gen(function* () {
          const current = yield* fetchVolume(input.volumeId);
          const events =
            current.incomplete?.operation === context.operationId
              ? (yield* clearWrite(current)).events
              : [];
          return { events, result: undefined, checkpoint: next };
        }),
      );
      return yield* ended(error);
    }),
    cleanup: (context, input) =>
      Effect.andThen(putBack(context, input), discardAbandonedScratch(context, input)),
  });

  return { putBack, check, stop, replace, start };
});

export type RestoreSteps = Effect.Success<ReturnType<typeof makeRestoreSteps>>;
