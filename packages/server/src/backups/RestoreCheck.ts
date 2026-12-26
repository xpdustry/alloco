import { FileMode, Ids } from "@alloco/contract";
import { Host } from "@alloco/runtime/host/Host.ts";
import { HOST_ROOT_UID, HOST_ROOT_GID, diskUid, diskGid } from "@alloco/runtime/host/Ownership.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import type { CheckJob, RestoreJob } from "@alloco/worker/WorkerJobs.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { StepRefused, StepFailed } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import * as DiskRoom from "#storage/DiskRoom.ts";
import { archiveOf } from "#storage/ManagedPlaces.ts";
import { ownershipIn } from "#storage/VolumeOwnership.ts";
import {
  type VolumeRecord,
  type VolumeOwner,
  emptyRoomOf,
  DEFAULT_BLOCK_BYTES,
} from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";

import { BackupKind } from "./BackupRecords.ts";
import {
  noRoom,
  SCRATCH_ROOT,
  type WorkerOutcome,
  archiveFailure,
  type BackupScratch,
} from "./BackupScratch.ts";
import { ReplaceInput, specs } from "./BackupStepStates.ts";
import type { resolver } from "./BackupTargets.ts";
import { digester } from "./store/BackupDestination.ts";
import { BackupStore } from "./store/BackupStore.ts";
import { readBackup } from "./StoredBackups.ts";

const READ_ONLY = FileMode.of({ owner: { r: true } });

/** Where a restore keeps the archive it fetched: either kind, the restore worker tells them apart. */
export const RESTORE_ARCHIVE = "restore.archive";

/**
 * A restore failure that changed nothing: it ends the operation, whose cleanup restores the
 * servers.
 */
export const unchanged = (error: { readonly message: string }) =>
  Effect.fail(
    StepRefused.make({
      reason: error.message.endsWith(".")
        ? `${error.message} Nothing was changed.`
        : `${error.message}; nothing was changed`,
    }),
  );

interface RestoreCheckDependencies {
  readonly resolve: Effect.Success<typeof resolver>;
  readonly backupsDir: string;
  readonly scratchRoot: string;
  readonly prepared: BackupScratch["prepared"];
  readonly discardAbandonedScratch: BackupScratch["discardAbandonedScratch"];
}

export const makeRestoreCheck = Effect.fnUntraced(function* ({
  resolve,
  backupsDir,
  scratchRoot,
  prepared,
  discardAbandonedScratch,
}: RestoreCheckDependencies) {
  const readDb = yield* ReadDb;
  const room = yield* DiskRoom.DiskRoom;
  const host = yield* Host;
  const store = yield* BackupStore;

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

  return { restoreJob, sourceOf, staged, fetch, finished, check };
});

export type RestoreCheck = Effect.Success<ReturnType<typeof makeRestoreCheck>>;
