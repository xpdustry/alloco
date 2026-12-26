import { FileMode, Ids } from "@alloco/contract";
import type { VolumeLost } from "@alloco/runtime/engine/VolumePresence.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import type { WorkerDiskCapReached, WorkerFailed } from "@alloco/runtime/worker/WorkerErrors.ts";
import { zstdBound } from "@alloco/worker/Codecs.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import * as DiskRoom from "#storage/DiskRoom.ts";
import * as QuietVolume from "#storage/QuietVolume.ts";
import { DEFAULT_VOLUMES_DIR, fetchVolume } from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";

import { STEPS } from "./BackupStepStates.ts";
import { StoredDestination } from "./BackupTargets.ts";

/**
 * Mode of the root-owned scratch root: others may traverse to their own directory but not list it.
 */
export const SCRATCH_ROOT = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { x: true },
  other: { x: true },
});

export const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });

/** Where backups and restores stage archives: next to the volumes, outside every quota. */
export const scratchRootOf = (volumesDir: string | undefined) =>
  `${volumesDir ?? DEFAULT_VOLUMES_DIR}/.scratch`;

/** A backup archive: the volume's tar, compressed with zstd. Older backups are plain `.tar`. */
export const ARCHIVE = "archive.tar.zst";

/** Where a copy's snapshot waits in its scratch directory for `store` to archive it. */
export const SNAPSHOT = "snapshot";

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
export const noRoom = (refusal: DiskRoom.NoDiskRoom) =>
  Effect.fail(StepRefused.make({ reason: refusal.general }));

/** The disk `store` needs to archive a snapshot: the archive, plus what the snapshot can hold as writers change the volume. */
export const packedBytes = (tarBytes: number, heldBytes: number) => zstdBound(tarBytes) + heldBytes;

/**
 * Maps a stopped archive job's worker result to a step error. A refused backup changed nothing
 * and a retry on the same volume cannot succeed, so it fails the operation outright: a person
 * fixes the volume and backs it up again, with no lock held meanwhile.
 */
export const archiveFailure = (
  failure: WorkerOutcome,
  what: string,
  job: "backup" | "restore",
  advice = "",
): WorkerOutcome | StepFailed | StepRefused => {
  const result = AllocoWorker.resultOf(failure.logs);
  if (Option.isNone(result) || result.value.status === "ok") return failure;
  if (result.value.status === "stopped") {
    return StepFailed.make({ reason: `${what} failed: stopped` });
  }
  const said = result.value.detail ?? result.value.status;
  const tail =
    result.value.mutated === true ? `. The volume was partially overwritten. ${advice}` : "";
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

export type WorkerOutcome = WorkerFailed | WorkerDiskCapReached;

/**
 * A lost engine volume cannot be backed up or restored into: nothing changed, and retries cannot
 * succeed.
 */
export const refuseLost = (lost: VolumeLost) =>
  Effect.fail(StepRefused.make({ reason: lost.message }));

interface BackupScratchDependencies {
  readonly scratchRoot: string;
}

export const makeBackupScratch = Effect.fnUntraced(function* ({
  scratchRoot,
}: BackupScratchDependencies) {
  const host = yield* Host;
  const readDb = yield* ReadDb;

  /**
   * Removes scratch on abandon (after the runner stopped the worker); a retry still needs it. What
   * cannot be removed is left to the hourly retention pass, so it never keeps the locks.
   */
  const discardAbandonedScratch = Effect.fn("BackupSteps.discardAbandonedScratch")(function* (
    context: StepDefinitions.CleanupContext,
    input: { readonly backupId: Ids.BackupId },
  ) {
    if (context.reason !== "abandon") return;
    const owner =
      context.tag === STEPS.check || context.tag === STEPS.replace
        ? context.operationId
        : input.backupId;
    yield* host
      .removeTree(`${scratchRoot}/${owner}`)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("an abandoned operation's scratch folder stays", error.message),
        ),
      );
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

  return { prepared, unitsOf, discardAbandonedScratch };
});

export type BackupScratch = Effect.Success<ReturnType<typeof makeBackupScratch>>;
