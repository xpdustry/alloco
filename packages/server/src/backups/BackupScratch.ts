/** What backup and restore steps share: the scratch folder their archives pass through. */
import { FileMode, Ids } from "@alloco/contract";
import type { VolumeLost } from "@alloco/runtime/engine/VolumePresence.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { HOST_ROOT_GID, HOST_ROOT_UID } from "@alloco/runtime/host/Ownership.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import type { WorkerFailed } from "@alloco/runtime/worker/WorkerErrors.ts";
import * as Effect from "effect/Effect";

import { StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import * as DiskRoom from "#storage/DiskRoom.ts";
import type * as QuietVolume from "#storage/QuietVolume.ts";
import { DEFAULT_VOLUMES_DIR, fetchVolume } from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";

import { STEPS } from "./BackupStepStates.ts";

/** Others may pass through to a folder of their own, but not list what is there. */
const PASSABLE = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { x: true },
  other: { x: true },
});
const PRIVATE = FileMode.of({ owner: { r: true, w: true, x: true } });

/** Next to the volumes, outside every quota. */
export const scratchRootOf = (volumesDir: string | undefined) =>
  `${volumesDir ?? DEFAULT_VOLUMES_DIR}/.scratch`;

/** An operation's error is for everyone who sees its volume. */
const noRoom = ({ general }: DiskRoom.NoDiskRoom) => StepRefused.make({ reason: general });

/** Nothing changed, and a retry cannot succeed. */
export const refuseLost = ({ message }: VolumeLost) => StepRefused.make({ reason: message });

/**
 * What a worker says of its failure. The volume of a refused backup has to change before one can
 * succeed, so that ends the operation, and no lock is held meanwhile.
 */
export const archiveFailure = (failure: WorkerFailed, what: string, job: "backup" | "restore") => {
  const result = AllocoWorker.resultOf(failure.logs);
  if (result === undefined || result.status === "ok") return failure;
  if (result.status === "stopped") return StepFailed.make({ reason: `${what} failed: stopped` });
  const said = result.detail ?? result.status;
  if (result.status === "disk_full") {
    const full = job === "backup" ? "ran out of scratch space" : "does not fit the volume";
    return StepFailed.make({ reason: `${what} ${full}: ${said}` });
  }
  if (result.status !== "refused") return StepFailed.make({ reason: `${what} failed: ${said}` });
  const reason = `${what} was refused: ${said}`;
  return job === "backup" ? StepRefused.make({ reason }) : StepFailed.make({ reason });
};

/** Handlers that end a step as `archiveFailure` says. */
export const archiveFailures = (what: string, job: "backup" | "restore") => ({
  WorkerFailed: (failure: WorkerFailed) => Effect.fail(archiveFailure(failure, what, job)),
});

export const makeBackupScratch = Effect.fnUntraced(function* (scratchRoot: string) {
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const room = yield* DiskRoom.DiskRoom;
  const owner = { uid: HOST_ROOT_UID, gid: HOST_ROOT_GID };

  /** A folder of `scratchRoot`. A worker that is not root can only open what it is `shared`. */
  const makeFolder = Effect.fnUntraced(function* (name: string, shared: boolean) {
    const directory = `${scratchRoot}/${name}`;
    yield* host.ensureVolumeDir(scratchRoot, { ...owner, mode: PASSABLE });
    yield* host.ensureVolumeDir(directory, { ...owner, mode: shared ? PASSABLE : PRIVATE });
    return directory;
  });

  /** Holds `bytes` of disk until the scope closes. */
  const hold = (what: string, bytes: number, path = scratchRoot) =>
    room.admit(what, [{ path, bytes }]).pipe(Effect.catchTags({ NoDiskRoom: noRoom }));

  /**
   * On abandon, once the worker is gone: a retry still needs it. What cannot be removed is left to
   * the hourly retention pass, so it never keeps the locks.
   */
  const discardAbandoned = Effect.fnUntraced(function* (
    { reason, tag, operationId }: StepDefinitions.CleanupContext,
    { backupId }: { readonly backupId: Ids.BackupId },
  ) {
    if (reason !== "abandon") return;
    const name = tag === STEPS.check || tag === STEPS.replace ? operationId : backupId;
    yield* host
      .removeTree(`${scratchRoot}/${name}`)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("an abandoned operation's scratch folder stays", error.message),
        ),
      );
  });

  const prepared = Effect.fn("BackupSteps.prepared")(function* (volumeId: Ids.VolumeId) {
    const volume = yield* readDb.read(fetchVolume(volumeId));
    const { allocation, owner } = volume;
    const engineVolume = allocation?.preparation.engineVolume;
    if (allocation === null || engineVolume === undefined || owner === null) {
      return yield* StepFailed.make({ reason: `volume ${volumeId} is not prepared` });
    }
    const { directory } = allocation;
    const target: QuietVolume.Target = { volumeId, engineVolume, directory };
    return { volume, owner, directory, engineVolume, target };
  });

  return { makeFolder, hold, discardAbandoned, prepared };
});
export type BackupScratch = Effect.Success<ReturnType<typeof makeBackupScratch>>;
export type Prepared = Effect.Success<ReturnType<BackupScratch["prepared"]>>;
