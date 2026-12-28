import { BackupsGroup, GatewayGroup, Ids, Runtime, StorageGroup } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpApi, HttpApiClient } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { Command, UiHttpApi } from "effect/ui";

import { lastingLayer, panelApi } from "../api/apiBundle.ts";
import { follows } from "../api/follows.ts";
import { Mutations } from "../api/Mutations.ts";
import { ListVolumes } from "../api/sharedQueries.ts";
import { ListOperations } from "../operations/operationsApi.ts";
import { plural } from "../ui/format.ts";
import { notice, Notices } from "../ui/notices.ts";
import { explanationOf, problemOf } from "../ui/problem.ts";

class BackupsApi extends panelApi(
  HttpApi.make("alloco").add(BackupsGroup).add(StorageGroup).add(GatewayGroup),
) {}

class BackupsClient extends Context.Service<
  BackupsClient,
  HttpApiClient.ForApi<typeof BackupsApi>
>()("panel/BackupsClient") {
  static readonly layer = Layer.effect(BackupsClient, HttpApiClient.make(BackupsApi));
}

const contract = { api: BackupsApi, client: BackupsClient } as const;

export class ListProjectBackups extends UiHttpApi.QueryService<ListProjectBackups>()(
  "panel/ListProjectBackups",
  { ...contract, group: "backups", endpoint: "listBackups", ...follows("backup") },
) {}

/** What someone sees before they keep the files of a restore that stopped halfway. */
export class PreviewVolumeFiles extends UiHttpApi.QueryService<PreviewVolumeFiles>()(
  "panel/PreviewVolumeFiles",
  { ...contract, group: "storage", endpoint: "previewVolumeFiles", ...follows("volume") },
) {}

export class AcceptVolumeFiles extends UiHttpApi.CommandService<AcceptVolumeFiles>()(
  "panel/AcceptVolumeFiles",
  { ...contract, group: "storage", endpoint: "acceptVolumeFiles" },
) {
  static readonly layerLasting = lastingLayer(AcceptVolumeFiles, AcceptVolumeFiles.layer, () => ({
    done: "Files kept",
    refused: "Could not keep the files",
    invalidates: [ListVolumes],
  }));
}

export class ListBackupPolicies extends UiHttpApi.QueryService<ListBackupPolicies>()(
  "panel/ListBackupPolicies",
  { ...contract, group: "backups", endpoint: "listBackupPolicies", ...follows("backup_policy") },
) {}

export class ListBackupIntegrations extends UiHttpApi.QueryService<ListBackupIntegrations>()(
  "panel/ListBackupIntegrations",
  { ...contract, group: "gateway", endpoint: "listIntegrations", ...follows("integration") },
) {}

export class BackUpVolume extends UiHttpApi.CommandService<BackUpVolume>()("panel/BackUpVolume", {
  ...contract,
  group: "backups",
  endpoint: "backUpVolume",
}) {
  static readonly layerLasting = lastingLayer(BackUpVolume, BackUpVolume.layer, ({ query }) => ({
    done: query.kind === "export" ? "Export started" : "Backup started",
    refused:
      query.kind === "export" ? "Could not export the volume" : "Could not back up the volume",
    invalidates: [ListProjectBackups, ListOperations],
  }));
}

export class RestoreBackup extends UiHttpApi.CommandService<RestoreBackup>()(
  "panel/RestoreBackup",
  {
    ...contract,
    group: "backups",
    endpoint: "restoreBackup",
  },
) {
  static readonly layerLasting = lastingLayer(RestoreBackup, RestoreBackup.layer, () => ({
    done: "Restore started",
    refused: "Could not restore the backup",
    invalidates: [ListProjectBackups, ListOperations, ListVolumes],
  }));
}

export class DeleteBackup extends UiHttpApi.CommandService<DeleteBackup>()("panel/DeleteBackup", {
  ...contract,
  group: "backups",
  endpoint: "deleteBackup",
}) {
  static readonly layerLasting = lastingLayer(DeleteBackup, DeleteBackup.layer, () => ({
    done: "Backup deleted",
    refused: "Could not delete the backup",
    invalidates: [ListProjectBackups],
  }));
}

export class CreateBackupPolicy extends UiHttpApi.CommandService<CreateBackupPolicy>()(
  "panel/CreateBackupPolicy",
  { ...contract, group: "backups", endpoint: "createBackupPolicy" },
) {
  static readonly layerLasting = lastingLayer(CreateBackupPolicy, CreateBackupPolicy.layer, () => ({
    done: "Backup policy created",
    refused: "Could not create the backup policy",
    invalidates: [ListBackupPolicies],
  }));
}

export class UpdateBackupPolicy extends UiHttpApi.CommandService<UpdateBackupPolicy>()(
  "panel/UpdateBackupPolicy",
  { ...contract, group: "backups", endpoint: "updateBackupPolicy" },
) {
  static readonly layerLasting = lastingLayer(UpdateBackupPolicy, UpdateBackupPolicy.layer, () => ({
    done: "Backup policy saved",
    refused: "Could not save the backup policy",
    invalidates: [ListBackupPolicies],
  }));
}

export class DeleteBackupPolicy extends UiHttpApi.CommandService<DeleteBackupPolicy>()(
  "panel/DeleteBackupPolicy",
  { ...contract, group: "backups", endpoint: "deleteBackupPolicy" },
) {
  static readonly layerLasting = lastingLayer(DeleteBackupPolicy, DeleteBackupPolicy.layer, () => ({
    done: "Backup policy deleted",
    refused: "Could not delete the backup policy",
    invalidates: [ListBackupPolicies, ListVolumes],
  }));
}

export class SetVolumeBackupPolicy extends UiHttpApi.CommandService<SetVolumeBackupPolicy>()(
  "panel/SetVolumeBackupPolicy",
  { ...contract, group: "storage", endpoint: "setVolumeBackupPolicy" },
) {
  static readonly layerLasting = lastingLayer(
    SetVolumeBackupPolicy,
    SetVolumeBackupPolicy.layer,
    () => ({
      done: "Backup settings saved",
      refused: "Could not save the backup settings",
      invalidates: [ListVolumes],
    }),
  );
}

const BackupSetting = Runtime.VolumeBackupPolicyUpdate.mapFields(
  Struct.pick(["backupPolicyId", "backupsSkipped"]),
);

export class SetBackupPolicies extends Command.Service<SetBackupPolicies>()(
  "panel/SetBackupPolicies",
  {
    args: { volumeIds: Schema.Array(Ids.VolumeId), setting: BackupSetting },
    success: Schema.Void,
    error: Schema.Never,
  },
) {
  static readonly layer = SetBackupPolicies.toLayer(
    Effect.gen(function* () {
      const { storage } = yield* BackupsClient;
      const mutations = yield* Mutations;
      const notices = yield* Notices;
      return ({ volumeIds, setting }) => {
        const setOne = Effect.fnUntraced(function* (volumeId: Ids.VolumeId) {
          const params = { volumeId };
          const { volume } = yield* storage.getVolume({ params });
          if (volume.backupPolicyId !== null || volume.backupsSkipped !== null) return false;
          const payload = { ...setting, revision: volume.revision };
          yield* storage.setVolumeBackupPolicy({ params, payload });
          return true;
        });
        const told = Effect.partition(volumeIds, setOne, { concurrency: 4 }).pipe(
          Effect.flatMap(([done, failures]) => {
            const changed = done.filter(Boolean).length;
            const kept = done.length - changed;
            const problem = failures.length === 0 ? null : problemOf(failures[0]);
            const lines = [
              kept === 0 ? "" : `${kept} already had another choice.`,
              problem === null ? "" : `${failures.length} failed: ${explanationOf(problem)}`,
            ];
            return notices.post(
              notice(
                problem !== null ? "danger" : changed > 0 ? "success" : "info",
                `${changed} of ${plural(volumeIds.length, "volume")} changed`,
                lines.join(" ").trim(),
              ),
            );
          }),
        );
        const refused = "Could not save the backup settings";
        return mutations.run({ refused, invalidates: [ListVolumes] }, told);
      };
    }),
  );
}

export const backupRecordsLayer = Layer.mergeAll(
  ListProjectBackups.layer,
  ListVolumes.layerLive,
  PreviewVolumeFiles.layer,
  AcceptVolumeFiles.layerLasting,
  ListBackupPolicies.layer,
  ListBackupIntegrations.layer,
  BackUpVolume.layerLasting,
  RestoreBackup.layerLasting,
  DeleteBackup.layerLasting,
  CreateBackupPolicy.layerLasting,
  UpdateBackupPolicy.layerLasting,
  DeleteBackupPolicy.layerLasting,
  SetVolumeBackupPolicy.layerLasting,
  SetBackupPolicies.layer,
).pipe(Layer.provide(BackupsClient.layer));
