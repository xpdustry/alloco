import { Ids } from "@alloco/contract";
import { Host } from "@alloco/runtime/host/Host.ts";
import { diskUid } from "@alloco/runtime/host/Ownership.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { StepFailed } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { ownershipIn } from "#storage/VolumeOwnership.ts";
import { recordWrite, finishWrite, fetchVolume } from "#storage/VolumeRows.ts";
import { VolumeWrites } from "#storage/VolumeWrites.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";
import * as VolumeMounters from "#units/VolumeMounters.ts";

import { BackupKind, backupChanged } from "./BackupRecords.ts";
import {
  type WorkerOutcome,
  archiveFailure,
  refuseLost,
  type BackupScratch,
} from "./BackupScratch.ts";
import { specs } from "./BackupStepStates.ts";
import { RESTORE_ARCHIVE, unchanged, type RestoreCheck } from "./RestoreCheck.ts";
import type { RestoreMounters } from "./RestoreMounters.ts";

const SizeRow = Schema.Struct({ size_bytes: Schema.NullOr(Schema.Int) });

const changedNothing = (failure: WorkerOutcome) =>
  Option.exists(
    AllocoWorker.resultOf(failure.logs),
    (result) => result.status !== "ok" && result.status !== "stopped" && result.mutated === false,
  );

interface ReplaceStepDependencies {
  readonly prepared: BackupScratch["prepared"];
  readonly restoreJob: RestoreCheck["restoreJob"];
  readonly sourceOf: RestoreCheck["sourceOf"];
  readonly scratchRoot: string;
  readonly restoreQuiet: RestoreMounters["restoreQuiet"];
  readonly writers: Effect.Success<typeof VolumeMounters.make>;
  readonly staged: RestoreCheck["staged"];
  readonly fetch: RestoreCheck["fetch"];
  readonly finished: RestoreCheck["finished"];
  readonly discardAbandonedScratch: BackupScratch["discardAbandonedScratch"];
  readonly putBack: RestoreMounters["putBack"];
}

export const makeReplaceStep = Effect.fnUntraced(function* ({
  prepared,
  restoreJob,
  sourceOf,
  scratchRoot,
  restoreQuiet,
  writers,
  staged,
  fetch,
  finished,
  discardAbandonedScratch,
  putBack,
}: ReplaceStepDependencies) {
  const host = yield* Host;
  const writes = yield* VolumeWrites;
  const readDb = yield* ReadDb;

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
      const what = `backup ${input.backupId}`;
      const saved = yield* Effect.map(checkpoint.read, Option.getOrUndefined);
      if (saved?.phase === "replaced") return yield* host.removeTree(directory);
      // A resumed attempt reads its own worker's verdict again; only a retry runs another worker
      // after one that may have written.
      const first = saved?.phase === "writing" ? saved.attempt : context.attempt;
      const wroteBefore = first < context.attempt;
      let replaced = false;
      let writing = saved?.phase === "writing";
      let untouched = false;
      const failed = (failure: WorkerOutcome) => {
        untouched = changedNothing(failure);
        return Effect.fail(archiveFailure(failure, what, "restore"));
      };
      const replacing = Effect.gen(function* () {
        const found = yield* prepared(input.volumeId);
        const { volume, owner, target } = found;
        const quiet = yield* restoreQuiet(input.volumeId);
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
            Effect.map(
              recordWrite(volume.id, context.operationId, "restore", input.backupId),
              (events) => ({
                events,
                result: undefined,
                checkpoint: { phase: "writing" as const, attempt: first },
              }),
            ),
          )
          .pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                writing = true;
              }),
            ),
          );
        yield* writers.whileQuiet(
          context,
          [target],
          quiet,
          writes.exclusive(
            volume.id,
            Effect.gen(function* () {
              const returned = yield* writers.survey(context, [target], quiet);
              if (returned.length > 0) {
                return yield* StepFailed.make({
                  reason: writing
                    ? "A server mounted the volume again before the restore could finish."
                    : "A server mounted the volume again before the restore could start.",
                });
              }
              yield* startWriting;
              yield* run;
              yield* verifyVolume(input.volumeId);
            }),
          ),
        );
        // Record the write before its archive goes: a retry after a failed commit would run
        // the worker without it, and blame the volume for an archive it could not open.
        yield* checkpoint.commit(
          Effect.gen(function* () {
            const completed = yield* finishWrite({ volume: input.volumeId });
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
              checkpoint: { phase: "replaced" as const },
            };
          }),
        );
        replaced = true;
        yield* host.removeTree(directory);
      });
      // A restore that ends having changed nothing needs its archive no more.
      const ended = (error: { readonly message: string }) =>
        host.removeTree(directory).pipe(Effect.andThen(unchanged(error)));
      yield* replacing.pipe(
        Effect.catch((error) => {
          if (replaced) return Effect.fail(error);
          if (!writing) return ended(error);
          if (!untouched || wroteBefore) {
            return Effect.gen(function* () {
              const { incomplete } = yield* readDb.read(fetchVolume(input.volumeId));
              const safety = incomplete?.safety;
              const advice =
                safety == null
                  ? "There is no safety backup. Retry the restore or choose another backup."
                  : incomplete?.available === true
                    ? `Safety backup ${safety} is complete. Retry or abandon and restore it.`
                    : `Safety backup ${safety} is missing. Restore another backup.`;
              const warning = wroteBefore
                ? "An earlier attempt partially overwrote the volume."
                : "The files may be half replaced.";
              return yield* StepFailed.make({
                reason: `${error.message.trimEnd()}
${warning} ${advice} Abandon leaves the volume blocked for servers and backups.`,
              });
            });
          }
          return checkpoint
            .commit(
              Effect.map(finishWrite({ operation: context.operationId }), (events) => ({
                events,
                result: undefined,
                checkpoint: { phase: "fetched" as const },
              })),
            )
            .pipe(Effect.andThen(ended(error)));
        }),
      );
    }),
    cleanup: (context, input) =>
      Effect.andThen(putBack(context, input), discardAbandonedScratch(context, input)),
  });

  return { replace };
});
