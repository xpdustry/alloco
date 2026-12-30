import { HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import { EngineOffline } from "../Errors.ts";
import * as Ids from "../Ids.ts";
import * as Runtime from "../Runtime.ts";
import { Authentication } from "./Authentication.ts";
import {
  ProjectParams,
  UnitParams,
  VolumeParams,
  Query,
  created,
  removed,
  del,
  get,
  idList,
  patch,
  post,
  put,
} from "./Endpoints.ts";

const SeenRevision = Query.seq.annotate({
  description: "Expected revision; returns 409 if changed.",
});

export class StorageGroup extends HttpApiGroup.make("storage")
  .add(
    get("listVolumes", "/projects/:projectId/volumes", {
      params: ProjectParams,
      success: Runtime.VolumeList,
    }),
    get("getVolumes", "/volumes", {
      query: { projectIds: idList(Ids.ProjectId) },
      success: Runtime.ProjectVolumeList,
    }),
    post("createVolume", "/projects/:projectId/volumes", {
      params: ProjectParams,
      payload: Runtime.VolumeCreate,
      success: created(Runtime.Volume),
    }),
    get("getVolume", "/volumes/:volumeId", {
      params: VolumeParams,
      success: Runtime.VolumeSnapshot,
    }),
    get("previewVolumeFiles", "/volumes/:volumeId/accept-files", {
      params: VolumeParams,
      success: Runtime.VolumeSnapshot,
    }),
    post("acceptVolumeFiles", "/volumes/:volumeId/accept-files", {
      params: VolumeParams,
      payload: Runtime.AcceptVolumeFiles,
      success: Runtime.Volume,
    }),
    patch("updateVolumeCap", "/volumes/:volumeId/cap", {
      params: VolumeParams,
      payload: Runtime.VolumeCapUpdate,
      success: Runtime.Volume,
    }),
    del("deleteVolume", "/volumes/:volumeId", {
      params: VolumeParams,
      query: {
        deleteBackups: Schema.optional(
          Query.flag.annotate({
            description:
              "If `true`, also deletes all backups for this volume; else fails with `volume_has_backups`.",
          }),
        ),
      },
      success: removed,
      error: EngineOffline,
    }),
    put("setVolumeBackupPolicy", "/volumes/:volumeId/backup-policy", {
      params: VolumeParams,
      payload: Runtime.VolumeBackupPolicyUpdate,
      success: Runtime.Volume,
    }),
    get("getVolumeUsage", "/volumes/:volumeId/usage", {
      params: VolumeParams,
      success: Runtime.VolumeUsageSnapshot,
    }),
    get("getVolumeUsages", "/volume-usages", {
      query: { volumeIds: idList(Ids.VolumeId) },
      success: Runtime.VolumeUsageList,
    }),
    get("listManagedFiles", "/units/:unitId/managed-files", {
      params: UnitParams,
      success: Runtime.ManagedFileList,
    }),
    post("createManagedFile", "/units/:unitId/managed-files", {
      params: UnitParams,
      payload: Runtime.ManagedFileCreate,
      success: created(Runtime.ManagedFile),
    }),
    post("previewManagedFile", "/units/:unitId/managed-files/preview", {
      params: UnitParams,
      payload: Runtime.ManagedFilePreviewRequest,
      success: Runtime.ManagedFilePreview,
    }),
    patch("updateManagedFile", "/units/:unitId/managed-files/:fileId", {
      params: { ...UnitParams, fileId: Ids.ManagedFileId },
      payload: Runtime.ManagedFileUpdate,
      success: Runtime.ManagedFile,
    }),
    del("deleteManagedFile", "/units/:unitId/managed-files/:fileId", {
      params: { ...UnitParams, fileId: Ids.ManagedFileId },
      query: { revision: SeenRevision },
      success: removed,
    }),
    get("listKeyPatches", "/units/:unitId/key-patches", {
      params: UnitParams,
      success: Runtime.KeyPatchList,
    }),
    put("setKeyPatch", "/units/:unitId/key-patches", {
      params: UnitParams,
      payload: Runtime.KeyPatchSet,
      success: Runtime.KeyPatch,
    }),
    del("deleteKeyPatch", "/units/:unitId/key-patches", {
      params: UnitParams,
      query: { target: Schema.String.check(Schema.isMinLength(1)), revision: SeenRevision },
      success: removed,
    }),
  )
  .middleware(Authentication) {}
