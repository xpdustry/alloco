import { Ids } from "@alloco/contract";
import { Host } from "@alloco/runtime/host/Host.ts";
import { diskUid } from "@alloco/runtime/host/Ownership.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { saidBy, StepFailed } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { ownershipIn } from "#storage/VolumeOwnership.ts";
import { recordWrite, clearWrite, fetchVolume } from "#storage/VolumeRows.ts";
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
import { into, Restore } from "./VolumeMachines.ts";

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

  return { replace };
});
