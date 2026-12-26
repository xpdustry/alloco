import { Access, Ids } from "@alloco/contract";
import { isPrepared } from "@alloco/runtime/engine/VolumePresence.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as Locks from "#ops/Locks.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import type { Submission } from "#ops/OperationSubmission.ts";
import * as DiskRoom from "#storage/DiskRoom.ts";
import { requireComplete, writersOf, workScopeOf } from "#storage/VolumeRows.ts";
import { Volumes } from "#storage/VolumeService.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Conflict } from "#store/StoreErrors.ts";

import {
  backupSteps,
  restartsOf,
  refuseIfDestinationGone,
  refuseIfPolicyChanged,
  refuseWhileStarting,
  refuseIfMountersChanged,
  refuseIfFiledElsewhere,
  listingOf,
  revealOf,
  refuseManualPastLimit,
  restoreSteps,
  refuseLargerThan,
  refuseUnlessFinished,
  refuseIfPreparedSince,
} from "./BackupPlans.ts";
import { BackupKind } from "./BackupRecords.ts";
import { rowOf } from "./BackupRows.ts";
import { backupClaims } from "./BackupScratch.ts";
import type { Options } from "./BackupService.ts";
import { StoredDestination } from "./BackupTargets.ts";

interface BackupRequestsDependencies {
  readonly scratchRoot: string;
  readonly backupsDir: string;
  readonly options: Options;
}

export const makeBackupRequests = Effect.fnUntraced(function* ({
  scratchRoot,
  backupsDir,
  options,
}: BackupRequestsDependencies) {
  const authorizer = yield* Authorizer;
  const volumes = yield* Volumes;
  const room = yield* DiskRoom.DiskRoom;
  const readDb = yield* ReadDb;
  const operationRunner = yield* OperationRunner;

  const admitted = (principal: Principal, checks: Arr.NonEmptyReadonlyArray<Access.Check>) =>
    authorizer.admits(principal, checks).pipe(Effect.catchTags({ Invalid: Effect.die }));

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
    yield* room.check(what, claims).pipe(Effect.catchTags({ HostFsError: Effect.die }));
  });

  const backupSubmission = Effect.fn("Backups.backupSubmission")(function* (
    volumeId: Ids.VolumeId,
    kind: BackupKind,
  ) {
    return yield* readDb.read(
      Effect.gen(function* () {
        const { volume, steps, policy, destination, backupId } = yield* backupSteps(
          volumeId,
          kind,
          options.workerImage,
        );
        const writers = yield* writersOf(volumeId);
        const units = Arr.dedupe(Arr.map(writers, (writer) => writer.unitId));
        const scope = yield* workScopeOf(volumeId, volume.projectId);
        const submission = {
          kind: "volume.backup",
          scope,
          steps,
          locks: [Locks.volumeLock(volumeId), ...Arr.map(units, Locks.unitLock)],
          requiredChecks: restartsOf(units),
          refs: { volumeId },
          input: { volumeId, kind },
          ...(kind === "export"
            ? { history: { verb: "volume.export", detail: { volumeId, volume: volume.name } } }
            : {}),
          beforeInsert: () =>
            Effect.all(
              [
                requireComplete({ volume: volumeId }),
                refuseIfDestinationGone(destination),
                refuseIfPolicyChanged(volumeId, kind, policy),
                refuseIfMountersChanged(volumeId, units, writersOf),
                refuseIfFiledElsewhere(volume, scope),
              ],
              { concurrency: 1, discard: true },
            ),
        } satisfies Submission<Conflict>;
        return {
          submission,
          destination,
          backupId,
          volume,
        };
      }),
    );
  });

  const backupChecks = (volume: Ids.VolumeId) =>
    readDb.read(
      Effect.map(writersOf(volume), (writers): Arr.NonEmptyReadonlyArray<Access.Check> => [
        { action: "backup.create", targets: { volume } },
        ...restartsOf(Arr.dedupe(Arr.map(writers, (writer) => writer.unitId))),
      ]),
    );

  const restoreChecks = (backup: Ids.BackupId, target?: Ids.VolumeId) =>
    readDb.read(
      Effect.map(rowOf(backup), (row): Arr.NonEmptyReadonlyArray<Access.Check> => [
        listingOf(row),
        { action: "volume.restore", targets: { volume: target ?? row.volume_id } },
        ...revealOf(row),
      ]),
    );

  const backup = Effect.fn("Backups.backup")(function* (
    principal: Principal,
    volumeId: Ids.VolumeId,
    kind: "manual" | "export" = "manual",
  ) {
    const { submission, destination, backupId, volume } = yield* backupSubmission(volumeId, kind);
    // Check permissions before disk room so unauthorized callers cannot probe volume size or free space.
    yield* admitted(principal, [
      { action: "backup.create", targets: { volume: volumeId } },
      ...submission.requiredChecks,
    ]);
    if (volume.allocation === null || !isPrepared(volume.allocation.preparation)) {
      return yield* Conflict.make({
        code: "backup_unavailable",
        detail: `${volume.name} is empty because no server has mounted it yet.`,
      });
    }
    yield* refuseWithoutRoom(
      kind === "export" ? "this export" : "this backup",
      volumeId,
      destination,
      0,
    ).pipe(Effect.catchTags({ NoDiskRoom: DiskRoom.refusedFor(authorizer, principal) }));
    const operationId = yield* operationRunner.submit(
      principal,
      "backup.create",
      { volume: volumeId },
      kind === "export"
        ? submission
        : {
            ...submission,
            beforeInsert: () =>
              Effect.andThen(submission.beforeInsert(), refuseManualPastLimit(volumeId)),
          },
    );
    return { operationId, backupId };
  });

  /** Never waits for the volume: a server that starts on it makes it busy. */
  const scheduled = Effect.fn("Backups.scheduled")(function* (volumeId: Ids.VolumeId) {
    const { submission, volume } = yield* backupSubmission(volumeId, "scheduled");
    if (volume.allocation === null || !isPrepared(volume.allocation.preparation))
      return yield* Conflict.make({
        code: "volume_incomplete",
        detail: "Volume preparation is incomplete.",
      });
    return yield* operationRunner.submitSystem(
      "backup policy",
      "backup.create",
      { volume: volumeId },
      {
        ...submission,
        beforeInsert: () =>
          Effect.andThen(submission.beforeInsert(), refuseWhileStarting(volumeId)),
      },
    );
  });

  const restore = Effect.fn("Backups.restore")(function* (
    principal: Principal,
    backupId: Ids.BackupId,
    input: { readonly keepStopped: boolean; readonly volumeId?: Ids.VolumeId | undefined },
  ) {
    const checks = yield* restoreChecks(backupId, input.volumeId);
    yield* admitted(principal, checks);
    const {
      volume,
      scope,
      steps,
      locks,
      checkMounters,
      archiveBytes,
      safetyDestination,
      sourceChecks,
      fresh,
      uploaded,
    } = yield* readDb.read(
      restoreSteps(backupId, input.keepStopped, options.workerImage, input.volumeId),
    );
    yield* refuseLargerThan(volume, archiveBytes);
    yield* refuseWithoutRoom("this restore", volume.id, safetyDestination, archiveBytes).pipe(
      Effect.catchTags({ NoDiskRoom: DiskRoom.refusedFor(authorizer, principal) }),
    );
    return yield* operationRunner.submit(
      principal,
      "volume.restore",
      { volume: volume.id },
      {
        kind: "volume.restore",
        scope,
        steps,
        locks,
        refs: { volumeId: volume.id, sourceBackupId: backupId },
        input: { volumeId: volume.id, backupId, keepStopped: input.keepStopped },
        requiredChecks: sourceChecks,
        ...(uploaded
          ? {
              history: {
                verb: "volume.import",
                detail: { volumeId: volume.id, volume: volume.name },
              },
            }
          : {}),
        beforeInsert: () =>
          Effect.all(
            [
              refuseUnlessFinished(backupId),
              refuseIfDestinationGone(safetyDestination),
              checkMounters,
              refuseIfFiledElsewhere(volume, scope),
              refuseIfPreparedSince(volume, fresh),
            ],
            { concurrency: 1, discard: true },
          ),
      },
    );
  });

  return { admitted, backupChecks, restoreChecks, backup, scheduled, restore };
});

export type BackupRequests = Effect.Success<ReturnType<typeof makeBackupRequests>>;
