import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Ids from "../Ids.ts";
import * as Runtime from "../Runtime.ts";
import { Authentication } from "./Authentication.ts";
import {
  EngineRefusals,
  ProjectParams,
  Query,
  SharedRefusals,
  UnitParams,
  VolumeParams,
  created,
  removed,
} from "./Endpoints.ts";

const SeenRevision = Query.seq.annotate({
  description: "Expected resource revision; returns 409 if it changed.",
});

export class StorageGroup extends HttpApiGroup.make("storage")
  .add(
    HttpApiEndpoint.get("listVolumes", "/projects/:projectId/volumes", {
      params: ProjectParams,
      success: Runtime.VolumeList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("createVolume", "/projects/:projectId/volumes", {
      params: ProjectParams,
      payload: Runtime.VolumeCreate,
      success: created(Runtime.Volume),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getVolume", "/volumes/:volumeId", {
      params: VolumeParams,
      success: Runtime.VolumeSnapshot,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("previewVolumeFiles", "/volumes/:volumeId/accept-files", {
      params: VolumeParams,
      success: Runtime.VolumeSnapshot,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("acceptVolumeFiles", "/volumes/:volumeId/accept-files", {
      params: VolumeParams,
      payload: Runtime.AcceptVolumeFiles,
      success: Runtime.Volume,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.patch("updateVolumeCap", "/volumes/:volumeId/cap", {
      params: VolumeParams,
      payload: Runtime.VolumeCapUpdate,
      success: Runtime.Volume,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("deleteVolume", "/volumes/:volumeId", {
      params: VolumeParams,
      query: {
        deleteBackups: Schema.optional(
          Query.flag.annotate({
            description:
              "When `true`, also deletes all backups and archives for this volume. Otherwise returns `volume_has_backups` with the backup count.",
          }),
        ),
      },
      success: removed,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.put("setVolumeBackupPolicy", "/volumes/:volumeId/backup-policy", {
      params: VolumeParams,
      payload: Runtime.VolumeBackupPolicyUpdate,
      success: Runtime.Volume,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getVolumeUsage", "/volumes/:volumeId/usage", {
      params: VolumeParams,
      success: Runtime.VolumeUsageSnapshot,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getVolumeDirectory", "/volumes/:volumeId/directory", {
      params: VolumeParams,
      success: Runtime.VolumeDirectory,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.put("acceptVolumeDirectory", "/volumes/:volumeId/directory", {
      params: VolumeParams,
      payload: Runtime.VolumeDirectoryAccept,
      success: removed,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.get("listManagedFiles", "/units/:unitId/managed-files", {
      params: UnitParams,
      success: Runtime.ManagedFileList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("createManagedFile", "/units/:unitId/managed-files", {
      params: UnitParams,
      payload: Runtime.ManagedFileCreate,
      success: created(Runtime.ManagedFile),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("previewManagedFile", "/units/:unitId/managed-files/preview", {
      params: UnitParams,
      payload: Runtime.ManagedFilePreviewRequest,
      success: Runtime.ManagedFilePreview,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.patch("updateManagedFile", "/units/:unitId/managed-files/:fileId", {
      params: { ...UnitParams, fileId: Ids.ManagedFileId },
      payload: Runtime.ManagedFileUpdate,
      success: Runtime.ManagedFile,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("deleteManagedFile", "/units/:unitId/managed-files/:fileId", {
      params: { ...UnitParams, fileId: Ids.ManagedFileId },
      query: { revision: SeenRevision },
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("listKeyPatches", "/units/:unitId/key-patches", {
      params: UnitParams,
      success: Runtime.KeyPatchList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.put("setKeyPatch", "/units/:unitId/key-patches", {
      params: UnitParams,
      payload: Runtime.KeyPatchSet,
      success: Runtime.KeyPatch,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("deleteKeyPatch", "/units/:unitId/key-patches", {
      params: UnitParams,
      query: { target: Schema.String.check(Schema.isMinLength(1)), revision: SeenRevision },
      success: removed,
      error: SharedRefusals,
    }),
  )
  .middleware(Authentication) {}
