import {
  BackupsGroup,
  GatewayGroup,
  Ids,
  Runtime,
  StorageGroup,
  Undeclared,
} from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpApi, HttpApiClient, HttpApiMiddleware } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { Command, UiHttpApi } from "effect/ui";

import { lasting, Mutations } from "../api/Mutations.ts";
import { ListVolumes } from "../api/sharedQueries.ts";
import { live, tracked } from "../api/tracked.ts";
import { ListOperations } from "../operations/operationsApi.ts";
import { plural } from "../ui/format.ts";
import { notice, Notices } from "../ui/notices.ts";
import { explanationOf, problemOf } from "../ui/problem.ts";

class BackupsApi extends HttpApi.make("alloco")
  .add(BackupsGroup)
  .add(StorageGroup)
  .add(GatewayGroup)
  .prefix("/v1")
  .middleware(HttpApiMiddleware.ProblemDetails)
  .middleware(Undeclared)
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" }) {}

class BackupsClient extends Context.Service<
  BackupsClient,
  HttpApiClient.ForApi<typeof BackupsApi>
>()("panel/BackupsClient") {
  static readonly layer = Layer.effect(BackupsClient, HttpApiClient.make(BackupsApi));
}

const contract = { api: BackupsApi, client: BackupsClient } as const;

export class ListProjectBackups extends UiHttpApi.QueryService<ListProjectBackups>()(
  "panel/ListProjectBackups",
  { ...contract, group: "backups", endpoint: "listBackups", ...live },
) {
  static readonly layerLive = tracked(ListProjectBackups, {
    shape: "list",
    topics: ["backup"],
    ids: ({ backups }) => backups.map(({ id }) => id),
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListProjectBackups.layer));
}

/** What someone sees before they keep the files of a restore that stopped halfway. */
export class PreviewVolumeFiles extends UiHttpApi.QueryService<PreviewVolumeFiles>()(
  "panel/PreviewVolumeFiles",
  { ...contract, group: "storage", endpoint: "previewVolumeFiles", ...live },
) {
  static readonly layerLive = tracked(PreviewVolumeFiles, {
    shape: "one",
    topics: ["volume"],
    ids: (_, { params }) => [params.volumeId],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(PreviewVolumeFiles.layer));
}

export class AcceptVolumeFiles extends UiHttpApi.CommandService<AcceptVolumeFiles>()(
  "panel/AcceptVolumeFiles",
  { ...contract, group: "storage", endpoint: "acceptVolumeFiles" },
) {
  static readonly layerLasting = lasting(AcceptVolumeFiles, () => ({
    done: "Files kept",
    refused: "Could not keep the files",
    invalidates: [ListVolumes],
  })).pipe(Layer.provide(AcceptVolumeFiles.layer));
}

export class ListBackupPolicies extends UiHttpApi.QueryService<ListBackupPolicies>()(
  "panel/ListBackupPolicies",
  { ...contract, group: "backups", endpoint: "listBackupPolicies", ...live },
) {
  static readonly layerLive = tracked(ListBackupPolicies, {
    shape: "list",
    topics: ["backup_policy"],
    ids: ({ policies }) => policies.map(({ id }) => id),
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListBackupPolicies.layer));
}

export class ListBackupIntegrations extends UiHttpApi.QueryService<ListBackupIntegrations>()(
  "panel/ListBackupIntegrations",
  { ...contract, group: "gateway", endpoint: "listIntegrations", ...live },
) {
  static readonly layerLive = tracked(ListBackupIntegrations, {
    shape: "list",
    topics: ["integration"],
    ids: ({ integrations }) => integrations.map(({ id }) => id),
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListBackupIntegrations.layer));
}

export class BackUpVolume extends UiHttpApi.CommandService<BackUpVolume>()("panel/BackUpVolume", {
  ...contract,
  group: "backups",
  endpoint: "backUpVolume",
}) {
  static readonly layerLasting = lasting(BackUpVolume, ({ query }) => ({
    done: query.kind === "export" ? "Export started" : "Backup started",
    refused:
      query.kind === "export" ? "Could not export the volume" : "Could not back up the volume",
    invalidates: [ListProjectBackups, ListOperations],
  })).pipe(Layer.provide(BackUpVolume.layer));
}

export class RestoreBackup extends UiHttpApi.CommandService<RestoreBackup>()(
  "panel/RestoreBackup",
  { ...contract, group: "backups", endpoint: "restoreBackup" },
) {
  static readonly layerLasting = lasting(RestoreBackup, () => ({
    done: "Restore started",
    refused: "Could not restore the backup",
    invalidates: [ListProjectBackups, ListOperations, ListVolumes],
  })).pipe(Layer.provide(RestoreBackup.layer));
}

export class DeleteBackup extends UiHttpApi.CommandService<DeleteBackup>()("panel/DeleteBackup", {
  ...contract,
  group: "backups",
  endpoint: "deleteBackup",
}) {
  static readonly layerLasting = lasting(DeleteBackup, () => ({
    done: "Backup deleted",
    refused: "Could not delete the backup",
    invalidates: [ListProjectBackups],
  })).pipe(Layer.provide(DeleteBackup.layer));
}

export class CreateBackupPolicy extends UiHttpApi.CommandService<CreateBackupPolicy>()(
  "panel/CreateBackupPolicy",
  { ...contract, group: "backups", endpoint: "createBackupPolicy" },
) {
  static readonly layerLasting = lasting(CreateBackupPolicy, () => ({
    done: "Backup policy created",
    refused: "Could not create the backup policy",
    invalidates: [ListBackupPolicies],
  })).pipe(Layer.provide(CreateBackupPolicy.layer));
}

export class UpdateBackupPolicy extends UiHttpApi.CommandService<UpdateBackupPolicy>()(
  "panel/UpdateBackupPolicy",
  { ...contract, group: "backups", endpoint: "updateBackupPolicy" },
) {
  static readonly layerLasting = lasting(UpdateBackupPolicy, () => ({
    done: "Backup policy saved",
    refused: "Could not save the backup policy",
    invalidates: [ListBackupPolicies],
  })).pipe(Layer.provide(UpdateBackupPolicy.layer));
}

export class DeleteBackupPolicy extends UiHttpApi.CommandService<DeleteBackupPolicy>()(
  "panel/DeleteBackupPolicy",
  { ...contract, group: "backups", endpoint: "deleteBackupPolicy" },
) {
  static readonly layerLasting = lasting(DeleteBackupPolicy, () => ({
    done: "Backup policy deleted",
    refused: "Could not delete the backup policy",
    invalidates: [ListBackupPolicies, ListVolumes],
  })).pipe(Layer.provide(DeleteBackupPolicy.layer));
}

export class SetVolumeBackupPolicy extends UiHttpApi.CommandService<SetVolumeBackupPolicy>()(
  "panel/SetVolumeBackupPolicy",
  { ...contract, group: "storage", endpoint: "setVolumeBackupPolicy" },
) {
  static readonly layerLasting = lasting(SetVolumeBackupPolicy, () => ({
    done: "Backup settings saved",
    refused: "Could not save the backup settings",
    invalidates: [ListVolumes],
  })).pipe(Layer.provide(SetVolumeBackupPolicy.layer));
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
  ListProjectBackups.layerLive,
  ListVolumes.layerLive,
  PreviewVolumeFiles.layerLive,
  AcceptVolumeFiles.layerLasting,
  ListBackupPolicies.layerLive,
  ListBackupIntegrations.layerLive,
  BackUpVolume.layerLasting,
  RestoreBackup.layerLasting,
  DeleteBackup.layerLasting,
  CreateBackupPolicy.layerLasting,
  UpdateBackupPolicy.layerLasting,
  DeleteBackupPolicy.layerLasting,
  SetVolumeBackupPolicy.layerLasting,
  SetBackupPolicies.layer,
).pipe(Layer.provide(BackupsClient.layer));
