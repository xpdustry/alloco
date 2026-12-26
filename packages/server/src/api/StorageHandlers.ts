import { Api, Ids, type Principal, type Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { Authorizer } from "#access/Authorizer.ts";
import { Backups } from "#backups/BackupService.ts";
import { KeyPatches } from "#storage/KeyPatches.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import type { VolumeRecord } from "#storage/VolumeRows.ts";
import { Volumes } from "#storage/VolumeService.ts";
import { EngineWatcher } from "#units/EngineWatcher.ts";
import { UnitReconciler } from "#units/UnitReconciler.ts";

import { asCaller, call, snapshot } from "./HandlerContext.ts";
import { concealed, type Known, problems } from "./ProblemMap.ts";
import { extractResourceReferences } from "./RequestResourceReferences.ts";

const volumeOf = (volume: VolumeRecord): Runtime.Volume => ({
  id: volume.id,
  projectId: volume.projectId,
  name: volume.name,
  capBytes: volume.capBytes,
  ownerUid: volume.owner?.uid ?? null,
  ownerGid: volume.owner?.gid ?? null,
  shareGroupGid: volume.shareGroupGid,
  backupPolicyId: volume.backupPolicyId,
  backupsSkipped: volume.backupsSkipped,
  includeManagedFiles: volume.includeManagedFiles,
  ...(volume.incomplete && {
    incomplete: {
      ...volume.incomplete,
      operation: volume.restoring ?? volume.incomplete.operation,
    },
  }),
  allocation:
    volume.allocation === null
      ? null
      : {
          id: volume.allocation.id,
          quota: volume.allocation.preparation.quota ?? null,
          createdAt: volume.allocation.createdAt,
        },
  mounters: Arr.map(volume.mounters, (mounter) => ({
    unitId: mounter.unitId,
    unitName: mounter.unitName,
    target: mounter.target,
    readOnly: mounter.readOnly,
  })),
  revision: volume.revision,
  createdAt: volume.createdAt,
});

export const layer = HttpApiBuilder.group(
  Api,
  "storage",
  Effect.fn("Storage.handlers")(function* (handlers) {
    const volumes = yield* Volumes;
    const reconciler = yield* UnitReconciler;
    const authorizer = yield* Authorizer;
    const backups = yield* Backups;
    const files = yield* ManagedFiles;
    const patches = yield* KeyPatches;
    const watcher = yield* EngineWatcher;

    const changeVolume = <E extends Known, R>(
      id: Ids.VolumeId,
      change: (principal: Principal) => Effect.Effect<VolumeRecord, E, R>,
    ) => call((principal) => Effect.map(change(principal), volumeOf)).pipe(concealed(id));

    const readVolume = (id: Ids.VolumeId, preview = false) =>
      call((principal) => volumes.get(principal, id, preview)).pipe(
        Effect.map(({ cursor, value }) => ({ cursor, volume: volumeOf(value) })),
        concealed(id),
      );
    return handlers
      .handle("listVolumes", ({ params }) =>
        call(volumes.list, params.projectId).pipe(
          Effect.map(({ cursor, value }) => ({ cursor, volumes: Arr.map(value, volumeOf) })),
        ),
      )
      .handle("createVolume", ({ params, payload }) =>
        call((principal) =>
          Effect.map(volumes.create(principal, params.projectId, payload), volumeOf),
        ),
      )
      .handle("getVolume", ({ params }) => readVolume(params.volumeId))
      .handle("previewVolumeFiles", ({ params }) => readVolume(params.volumeId, true))
      .handle("acceptVolumeFiles", ({ params, payload }) =>
        changeVolume(params.volumeId, (principal) =>
          volumes.acceptFiles(principal, params.volumeId, payload.revision, reconciler.wake),
        ),
      )
      .handle("updateVolumeCap", ({ params, payload }) =>
        changeVolume(params.volumeId, (principal) =>
          volumes.updateCap(principal, params.volumeId, payload),
        ),
      )
      .handle("setVolumeBackupPolicy", ({ params, payload }) =>
        changeVolume(params.volumeId, (principal) =>
          Effect.andThen(
            authorizer.sees(principal, [
              { id: params.volumeId },
              ...extractResourceReferences("storage.setVolumeBackupPolicy", { body: payload }),
            ]),
            volumes.setBackupPolicy(principal, params.volumeId, payload),
          ),
        ),
      )
      .handle("deleteVolume", ({ params, query }) =>
        asCaller((principal) =>
          problems(
            volumes
              .delete(principal, params.volumeId, { deleteBackups: query.deleteBackups === true })
              .pipe(
                // Delete backup archives best-effort now; failed removals are retried on the next sweep.
                Effect.tap((claimed) => Effect.ignore(backups.finishDeletions(claimed))),
                Effect.asVoid,
              ),
          ).pipe(concealed(params.volumeId)),
        ),
      )
      .handle("getVolumeUsage", ({ params }) =>
        call((principal) =>
          // Check visibility first via zipWith before running host disk I/O.
          Effect.zipWith(
            volumes.get(principal, params.volumeId),
            volumes.measureUsage(params.volumeId),
            ({ cursor }, usage) => ({
              cursor,
              usage: {
                volumeId: usage.volumeId,
                bytesUsed: usage.bytesUsed,
                inodesUsed: usage.inodesUsed,
                capBytes: usage.capBytes,
                source: usage.source,
                ...(usage.unmeasured === undefined ? {} : { unmeasured: usage.unmeasured }),
              },
            }),
          ),
        ).pipe(concealed(params.volumeId)),
      )
      .handle("getVolumeDirectory", ({ params }) =>
        call((principal) =>
          Effect.andThen(
            // Its paths and sizes are the node's, as Node Health shows them.
            authorizer.read(principal, (viewer) => viewer.require("node.health.read", {})),
            watcher.directoryOf(params.volumeId),
          ),
        ).pipe(concealed(params.volumeId)),
      )
      .handle("acceptVolumeDirectory", ({ params: { volumeId: volume }, payload }) =>
        call((principal) =>
          volumes.acceptDirectory(
            principal,
            volume,
            watcher.acceptDirectory(volume, payload.identity),
          ),
        ).pipe(concealed(volume)),
      )
      .handle("listManagedFiles", ({ params }) =>
        snapshot("files", files.list, params.unitId).pipe(concealed(params.unitId)),
      )
      .handle("createManagedFile", ({ params, payload }) =>
        call(files.create, params.unitId, payload).pipe(concealed(params.unitId)),
      )
      .handle("previewManagedFile", ({ params, payload }) =>
        call(files.preview, params.unitId, payload.content).pipe(concealed(params.unitId)),
      )
      .handle("updateManagedFile", ({ params, payload }) =>
        call(files.update, params.unitId, params.fileId, payload).pipe(concealed(params.fileId)),
      )
      .handle("deleteManagedFile", ({ params, query }) =>
        call(files.delete, params.unitId, params.fileId, query.revision).pipe(
          concealed(params.fileId),
        ),
      )
      .handle("listKeyPatches", ({ params }) =>
        snapshot("patches", patches.list, params.unitId).pipe(concealed(params.unitId)),
      )
      .handle("setKeyPatch", ({ params, payload }) =>
        call(patches.set, params.unitId, payload).pipe(concealed(params.unitId)),
      )
      .handle("deleteKeyPatch", ({ params, query }) =>
        call(patches.delete, params.unitId, query.target, query.revision).pipe(
          concealed(params.unitId),
        ),
      );
  }),
);
