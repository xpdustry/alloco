import { Api, Ids, type Principal, type Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { Authorizer } from "#access/Authorizer.ts";
import { Backups } from "#lifecycle/Backups.ts";
import { KeyPatches } from "#storage/KeyPatches.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import type { VolumeRecord } from "#storage/VolumeRows.ts";
import { Volumes } from "#storage/Volumes.ts";

import { asCaller } from "./Callers.ts";
import { referenced } from "./Named.ts";
import { concealed, type Known, problems, problemsOnEngine } from "./ProblemMap.ts";

const volumeOf = (volume: VolumeRecord): Runtime.Volume => ({
  id: volume.id,
  projectId: volume.projectId,
  name: volume.name,
  capBytes: volume.capBytes,
  ownerUid: volume.owner?.uid ?? null,
  ownerGid: volume.owner?.gid ?? null,
  shareGroupGid: volume.shareGroupGid,
  backupPolicyId: volume.backupPolicyId,
  includeManagedFiles: volume.includeManagedFiles,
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
    const authorizer = yield* Authorizer;
    const backups = yield* Backups;
    const files = yield* ManagedFiles;
    const patches = yield* KeyPatches;

    const changeVolume = <E extends Known, R>(
      id: Ids.VolumeId,
      change: (principal: Principal) => Effect.Effect<VolumeRecord, E, R>,
    ) =>
      asCaller((principal) =>
        problems(Effect.map(change(principal), volumeOf)).pipe(concealed(id)),
      );

    return handlers
      .handle("listVolumes", ({ params }) =>
        asCaller((principal) =>
          problems(volumes.list(principal, params.projectId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, volumes: Arr.map(value, volumeOf) })),
          ),
        ),
      )
      .handle("createVolume", ({ params, payload }) =>
        asCaller((principal) =>
          problems(Effect.map(volumes.create(principal, params.projectId, payload), volumeOf)),
        ),
      )
      .handle("getVolume", ({ params }) =>
        asCaller((principal) =>
          problems(volumes.get(principal, params.volumeId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, volume: volumeOf(value) })),
            concealed(params.volumeId),
          ),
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
              ...referenced("storage.setVolumeBackupPolicy", { body: payload }),
            ]),
            volumes.setBackupPolicy(principal, params.volumeId, payload),
          ),
        ),
      )
      .handle("deleteVolume", ({ params, query }) =>
        asCaller((principal) =>
          problemsOnEngine(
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
        asCaller((principal) =>
          problems(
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
        ),
      )
      .handle("listManagedFiles", ({ params }) =>
        asCaller((principal) =>
          problems(files.list(principal, params.unitId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, files: value })),
            concealed(params.unitId),
          ),
        ),
      )
      .handle("createManagedFile", ({ params, payload }) =>
        asCaller((principal) =>
          problems(files.create(principal, params.unitId, payload)).pipe(concealed(params.unitId)),
        ),
      )
      .handle("updateManagedFile", ({ params, payload }) =>
        asCaller((principal) =>
          problems(files.update(principal, params.unitId, params.fileId, payload)).pipe(
            concealed(params.fileId),
          ),
        ),
      )
      .handle("deleteManagedFile", ({ params, query }) =>
        asCaller((principal) =>
          problems(files.delete(principal, params.unitId, params.fileId, query.revision)).pipe(
            concealed(params.fileId),
          ),
        ),
      )
      .handle("listKeyPatches", ({ params }) =>
        asCaller((principal) =>
          problems(patches.list(principal, params.unitId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, patches: value })),
            concealed(params.unitId),
          ),
        ),
      )
      .handle("setKeyPatch", ({ params, payload }) =>
        asCaller((principal) =>
          problems(patches.set(principal, params.unitId, payload)).pipe(concealed(params.unitId)),
        ),
      )
      .handle("deleteKeyPatch", ({ params, query }) =>
        asCaller((principal) =>
          problems(patches.delete(principal, params.unitId, query.target, query.revision)).pipe(
            concealed(params.unitId),
          ),
        ),
      );
  }),
);
