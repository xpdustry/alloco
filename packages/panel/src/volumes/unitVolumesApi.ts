import { Ids, Runtime, StorageGroup } from "@alloco/contract";
import * as Context from "effect/Context";
import { HttpApi, HttpApiClient } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { UiHttpApi } from "effect/ui";

import { lastingLayer, panelApi } from "../api/apiBundle.ts";
import { GetOrganisationUsage, GetVolumeUsage, ListVolumes } from "../api/sharedQueries.ts";

class UnitStorageApi extends panelApi(HttpApi.make("alloco").add(StorageGroup)) {}

export class UnitStorageClient extends Context.Service<
  UnitStorageClient,
  HttpApiClient.ForApi<typeof UnitStorageApi>
>()("panel/UnitStorageClient") {
  static readonly layer = Layer.effect(UnitStorageClient, HttpApiClient.make(UnitStorageApi));
}

export const unitStorageContract = {
  api: UnitStorageApi,
  client: UnitStorageClient,
  group: "storage",
} as const;

export class CreateVolume extends UiHttpApi.CommandService<CreateVolume>()("panel/CreateVolume", {
  ...unitStorageContract,
  endpoint: "createVolume",
  args: { projectId: Ids.ProjectId, volume: Runtime.VolumeCreate },
  request: ({ projectId, volume }) => ({ params: { projectId }, payload: volume }),
  invalidates: ({ projectId }) => [ListVolumes.entry({ params: { projectId } })],
}) {
  static readonly layerLasting = lastingLayer(CreateVolume, CreateVolume.layer, ({ volume }) => ({
    done: `${volume.name} created`,
    refused: `Could not create ${volume.name}`,
  }));
}

export class ResizeVolume extends UiHttpApi.CommandService<ResizeVolume>()("panel/ResizeVolume", {
  ...unitStorageContract,
  endpoint: "updateVolumeCap",
  args: {
    projectId: Ids.ProjectId,
    volumeId: Ids.VolumeId,
    name: Schema.String,
    ...Runtime.VolumeCapUpdate.fields,
  },
  request: ({ volumeId, capBytes, revision }) => ({
    params: { volumeId },
    payload: { capBytes, revision },
  }),
  invalidates: ({ projectId, volumeId }) => [
    ListVolumes.entry({ params: { projectId } }),
    GetVolumeUsage.entry({ params: { volumeId } }),
  ],
}) {
  static readonly layerLasting = lastingLayer(ResizeVolume, ResizeVolume.layer, ({ name }) => ({
    done: `Disk limit of ${name} changed`,
    refused: `Could not change the disk limit of ${name}`,
  }));
}

export class DeleteVolume extends UiHttpApi.CommandService<DeleteVolume>()("panel/DeleteVolume", {
  ...unitStorageContract,
  endpoint: "deleteVolume",
  args: {
    projectId: Ids.ProjectId,
    volumeId: Ids.VolumeId,
    name: Schema.String,
    deleteBackups: Schema.Boolean,
  },
  request: ({ volumeId, deleteBackups }) => ({
    params: { volumeId },
    query: deleteBackups ? { deleteBackups } : {},
  }),
  invalidates: ({ projectId }) => [ListVolumes.entry({ params: { projectId } })],
}) {
  static readonly layerLasting = lastingLayer(DeleteVolume, DeleteVolume.layer, ({ name }) => ({
    done: `${name} deleted`,
    refused: `Could not delete ${name}`,
  }));
}

export const UnitVolumesApiLive = Layer.mergeAll(
  ListVolumes.layerLive,
  GetVolumeUsage.layerLive,
  GetOrganisationUsage.layerLive,
  CreateVolume.layerLasting,
  ResizeVolume.layerLasting,
  DeleteVolume.layerLasting,
).pipe(Layer.provide(UnitStorageClient.layer));
