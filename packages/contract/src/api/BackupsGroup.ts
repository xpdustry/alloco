import { HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Backups from "../Backups.ts";
import { EngineOffline, PayloadTooLarge } from "../Errors.ts";
import * as Ids from "../Ids.ts";
import * as Retention from "../Retention.ts";
import { Authentication } from "./Authentication.ts";
import {
  OrgParams,
  ProjectParams,
  VolumeParams,
  accepted,
  acceptedWith,
  created,
  removed,
  del,
  get,
  patch,
  post,
} from "./Endpoints.ts";

const BackupParams = { backupId: Ids.BackupId };

const BackupQuery = {
  kind: Schema.optional(
    Schema.Literals(["manual", "export"]).annotate({
      description: `\`manual\` (default) stays until deleted. \`export\` omits managed files and expires after ${Retention.EXPORT_KEPT_HOURS}h (latest only). ${Backups.PAUSES}`,
    }),
  ),
};

const UploadLength = Schema.String.check(Schema.isPattern(/^[0-9]+$/u)).pipe(
  Schema.decodeTo(Schema.FiniteFromString),
  Schema.check(Schema.isInt()),
);

const PolicyParams = { policyId: Ids.BackupPolicyId };

export class BackupsGroup extends HttpApiGroup.make("backups")
  .add(
    get("listBackupPolicies", "/orgs/:orgId/backup-policies", {
      params: OrgParams,
      success: Backups.BackupPolicyList,
    }),
    post("createBackupPolicy", "/orgs/:orgId/backup-policies", {
      params: OrgParams,
      payload: Backups.BackupPolicyCreate,
      success: created(Backups.BackupPolicy),
    }),
    patch("updateBackupPolicy", "/backup-policies/:policyId", {
      params: PolicyParams,
      payload: Backups.BackupPolicyUpdate,
      success: Backups.BackupPolicy,
    }),
    del("deleteBackupPolicy", "/backup-policies/:policyId", {
      params: PolicyParams,
      query: { replacement: Schema.optional(Ids.BackupPolicyId) },
      success: removed,
    }),
    get("listBackups", "/projects/:projectId/backups", {
      params: ProjectParams,
      success: Backups.BackupList,
    }),
    get("getBackup", "/backups/:backupId", {
      params: BackupParams,
      success: Backups.BackupSnapshot,
    }),
    del("deleteBackup", "/backups/:backupId", { params: BackupParams, success: removed }),
    post("backUpVolume", "/volumes/:volumeId/backups", {
      params: VolumeParams,
      query: BackupQuery,
      success: acceptedWith(Backups.BackupAccepted),
      error: EngineOffline,
    }),
    get("downloadBackup", "/backups/:backupId/archive", {
      params: BackupParams,
      success: Backups.BackupArchive,
    }),
    post("uploadVolumeArchive", "/volumes/:volumeId/uploads", {
      params: VolumeParams,
      headers: {
        "content-length": Schema.optional(UploadLength),
        [Backups.UPLOAD_LENGTH_HEADER]: Schema.optional(
          UploadLength.annotate({
            description: "Exact byte length when streaming without Content-Length.",
          }),
        ),
      },
      payload: Backups.VolumeUpload,
      success: created(Backups.Backup),
      error: PayloadTooLarge,
    }),
    post("restoreBackup", "/backups/:backupId/restore", {
      params: BackupParams,
      payload: Backups.RestoreRequest,
      success: accepted,
      error: EngineOffline,
    }),
  )
  .middleware(Authentication) {}
