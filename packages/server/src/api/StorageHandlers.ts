import { Api, type Runtime } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { Backups } from "#backups/Backups.ts";
import { KeyPatches } from "#storage/KeyPatches.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import type { VolumeRecord } from "#storage/VolumeRows.ts";
import { Volumes } from "#storage/Volumes.ts";
import { UnitReconciler } from "#units/UnitReconciler.ts";

import { as, by } from "./HandlerContext.ts";

const volumeOf = ({
  owner,
  restoring,
  incomplete,
  allocation,
  ...volume
}: VolumeRecord): Runtime.Volume => ({
  id: volume.id,
  projectId: volume.projectId,
  name: volume.name,
  capBytes: volume.capBytes,
  ownerUid: owner?.uid ?? null,
  ownerGid: owner?.gid ?? null,
  shareGroupGid: volume.shareGroupGid,
  backupPolicyId: volume.backupPolicyId,
  backupsSkipped: volume.backupsSkipped,
  includeManagedFiles: volume.includeManagedFiles,
  ...(incomplete && {
    incomplete: { ...incomplete, operation: restoring ?? incomplete.operation },
  }),
  allocation: allocation && {
    id: allocation.id,
    quota: allocation.preparation.quota ?? null,
    createdAt: allocation.createdAt,
  },
  mounters: volume.mounters,
  revision: volume.revision,
  createdAt: volume.createdAt,
});

export const layer = HttpApiBuilder.group(
  Api,
  "storage",
  Effect.fn("Storage.handlers")(function* (handlers) {
    const volumes = yield* Volumes;
    const reconciler = yield* UnitReconciler;
    const backups = yield* Backups;
    const files = yield* ManagedFiles;
    const patches = yield* KeyPatches;

    return handlers.handleAll({
      listVolumes: by((who, { params }) =>
        Effect.map(volumes.list(who, params.projectId), ({ cursor, value }) => ({
          cursor,
          volumes: value.map(volumeOf),
        })),
      ),
      getVolumes: by((who, { query }) =>
        Effect.map(volumes.listOf(who, query.projectIds), ({ cursor, value }) => ({
          cursor,
          projects: value.map((each) => ({ ...each, volumes: each.volumes.map(volumeOf) })),
        })),
      ),
      createVolume: by((who, { params, payload }) =>
        Effect.map(volumes.create(who, params.projectId, payload), volumeOf),
      ),
      getVolume: by((who, { params }) =>
        Effect.map(volumes.get(who, params.volumeId), ({ cursor, value }) => ({
          cursor,
          volume: volumeOf(value),
        })),
      ),
      previewVolumeFiles: by((who, { params }) =>
        Effect.map(volumes.get(who, params.volumeId, true), ({ cursor, value }) => ({
          cursor,
          volume: volumeOf(value),
        })),
      ),
      acceptVolumeFiles: by((who, { params, payload }) =>
        Effect.map(
          volumes.acceptFiles(who, params.volumeId, payload.revision, reconciler.wake),
          volumeOf,
        ),
      ),
      updateVolumeCap: by((who, { params, payload }) =>
        Effect.map(volumes.updateCap(who, params.volumeId, payload), volumeOf),
      ),
      setVolumeBackupPolicy: by((who, { params, payload }) =>
        Effect.map(volumes.setBackupPolicy(who, params.volumeId, payload), volumeOf),
      ),
      deleteVolume: by((who, { params, query: { deleteBackups = false } }) =>
        volumes.delete(who, params.volumeId, { deleteBackups }).pipe(
          // What cannot be removed now, the next sweep tries again.
          Effect.tap((claimed) => Effect.ignore(backups.finishDeletions(claimed))),
          Effect.asVoid,
        ),
      ),
      // Read first: nothing is measured on the disk for a caller who does not see the volume.
      getVolumeUsage: by((who, { params }) =>
        Effect.zipWith(
          volumes.get(who, params.volumeId),
          volumes.measureUsage(params.volumeId),
          ({ cursor }, usage) => ({ cursor, usage }),
        ),
      ),
      getVolumeUsages: by((who, { query }) => volumes.measureAll(who, query.volumeIds)),
      listManagedFiles: by((who, { params }) => files.list(who, params.unitId).pipe(as("files"))),
      createManagedFile: by((who, { params, payload }) =>
        files.create(who, params.unitId, payload),
      ),
      previewManagedFile: by((who, { params, payload }) =>
        files.preview(who, params.unitId, payload.content),
      ),
      updateManagedFile: by((who, { params, payload }) =>
        files.update(who, params.unitId, params.fileId, payload),
      ),
      deleteManagedFile: by((who, { params, query }) =>
        files.delete(who, params.unitId, params.fileId, query.revision),
      ),
      listKeyPatches: by((who, { params }) => patches.list(who, params.unitId).pipe(as("patches"))),
      setKeyPatch: by((who, { params, payload }) => patches.set(who, params.unitId, payload)),
      deleteKeyPatch: by((who, { params, query }) =>
        patches.delete(who, params.unitId, query.target, query.revision),
      ),
    });
  }),
);
