/** Endpoint group for volumes, quotas, usage, backup policies, and managed files and keys. */
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Ids from "../Ids.ts";
import * as Runtime from "../Runtime.ts";
import { Authentication } from "./Authentication.ts";
import {
  EngineRefusals,
  Approved,
  ProjectParams,
  Query,
  Refusals,
  UnitParams,
  VolumeParams,
  changed,
  created,
  removed,
} from "./Endpoints.ts";

const SeenRevision = Query.seq.annotate({
  description: "The revision the caller saw: refused (409) once it is at another.",
});

export class StorageGroup extends HttpApiGroup.make("storage")
  .add(
    HttpApiEndpoint.get("listVolumes", "/projects/:projectId/volumes", {
      params: ProjectParams,
      success: Runtime.VolumeList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("createVolume", "/projects/:projectId/volumes", {
      params: ProjectParams,
      headers: Approved,
      payload: Runtime.VolumeCreate,
      success: created(Runtime.Volume),
      error: Refusals,
    }),
    HttpApiEndpoint.get("getVolume", "/volumes/:volumeId", {
      params: VolumeParams,
      success: Runtime.VolumeSnapshot,
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updateVolumeCap", "/volumes/:volumeId/cap", {
      params: VolumeParams,
      headers: Approved,
      payload: Runtime.VolumeCapUpdate,
      success: changed(Runtime.Volume),
      error: Refusals,
    }),
    HttpApiEndpoint.delete("deleteVolume", "/volumes/:volumeId", {
      params: VolumeParams,
      headers: Approved,
      query: {
        deleteBackups: Schema.optional(
          Query.flag.annotate({
            description:
              "`true` deletes every backup of the volume with it, their archives included. Without it, a volume that has backups is refused with `volume_has_backups` and their number.",
          }),
        ),
      },
      success: removed,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.put("setVolumeBackupPolicy", "/volumes/:volumeId/backup-policy", {
      params: VolumeParams,
      headers: Approved,
      payload: Runtime.VolumeBackupPolicyUpdate,
      success: changed(Runtime.Volume),
      error: Refusals,
    }),
    HttpApiEndpoint.get("getVolumeUsage", "/volumes/:volumeId/usage", {
      params: VolumeParams,
      success: Runtime.VolumeUsageSnapshot,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listManagedFiles", "/units/:unitId/managed-files", {
      params: UnitParams,
      success: Runtime.ManagedFileList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("createManagedFile", "/units/:unitId/managed-files", {
      params: UnitParams,
      headers: Approved,
      payload: Runtime.ManagedFileCreate,
      success: created(Runtime.ManagedFile),
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updateManagedFile", "/units/:unitId/managed-files/:fileId", {
      params: { ...UnitParams, fileId: Ids.ManagedFileId },
      headers: Approved,
      payload: Runtime.ManagedFileUpdate,
      success: changed(Runtime.ManagedFile),
      error: Refusals,
    }),
    HttpApiEndpoint.delete("deleteManagedFile", "/units/:unitId/managed-files/:fileId", {
      params: { ...UnitParams, fileId: Ids.ManagedFileId },
      query: { revision: SeenRevision },
      headers: Approved,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listKeyPatches", "/units/:unitId/key-patches", {
      params: UnitParams,
      success: Runtime.KeyPatchList,
      error: Refusals,
    }),
    HttpApiEndpoint.put("setKeyPatch", "/units/:unitId/key-patches", {
      params: UnitParams,
      headers: Approved,
      payload: Runtime.KeyPatchSet,
      success: changed(Runtime.KeyPatch),
      error: Refusals,
    }),
    HttpApiEndpoint.delete("deleteKeyPatch", "/units/:unitId/key-patches", {
      params: UnitParams,
      query: { target: Schema.String.check(Schema.isMinLength(1)), revision: SeenRevision },
      headers: Approved,
      success: removed,
      error: Refusals,
    }),
  )
  .middleware(Authentication) {}
