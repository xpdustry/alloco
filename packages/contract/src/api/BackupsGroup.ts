import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Backups from "../Backups.ts";
import { PayloadTooLarge } from "../Errors.ts";
import * as Ids from "../Ids.ts";
import * as Retention from "../Retention.ts";
import { Authentication } from "./Authentication.ts";
import {
  EngineRefusals,
  OrgParams,
  ProjectParams,
  SharedRefusals,
  UpstreamRefusals,
  VolumeParams,
  accepted,
  acceptedWith,
  created,
  removed,
} from "./Endpoints.ts";

const BackupParams = { backupId: Ids.BackupId };

const BackupQuery = {
  kind: Schema.optional(
    Schema.Literals(["manual", "export"]).annotate({
      description: `Backup kind. \`manual\` (default) stays until deleted. \`export\` creates a downloadable copy without managed files, stored locally for ${Retention.EXPORT_KEPT_HOURS} hours (only the latest export is kept per volume). ${Backups.PAUSES}`,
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
    HttpApiEndpoint.get("listBackupPolicies", "/orgs/:orgId/backup-policies", {
      params: OrgParams,
      success: Backups.BackupPolicyList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("createBackupPolicy", "/orgs/:orgId/backup-policies", {
      params: OrgParams,
      payload: Backups.BackupPolicyCreate,
      success: created(Backups.BackupPolicy),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.patch("updateBackupPolicy", "/backup-policies/:policyId", {
      params: PolicyParams,
      payload: Backups.BackupPolicyUpdate,
      success: Backups.BackupPolicy,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("deleteBackupPolicy", "/backup-policies/:policyId", {
      params: PolicyParams,
      query: { replacement: Schema.optional(Ids.BackupPolicyId) },
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("listBackups", "/projects/:projectId/backups", {
      params: ProjectParams,
      success: Backups.BackupList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getBackup", "/backups/:backupId", {
      params: BackupParams,
      success: Backups.BackupSnapshot,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("deleteBackup", "/backups/:backupId", {
      params: BackupParams,
      success: removed,
      error: UpstreamRefusals,
    }),
    HttpApiEndpoint.post("backUpVolume", "/volumes/:volumeId/backups", {
      params: VolumeParams,
      query: BackupQuery,
      success: acceptedWith(Backups.BackupAccepted),
      error: EngineRefusals,
    }),
    HttpApiEndpoint.get("downloadBackup", "/backups/:backupId/archive", {
      params: BackupParams,
      success: Backups.BackupArchive,
      error: UpstreamRefusals,
    }),
    HttpApiEndpoint.post("uploadVolumeArchive", "/volumes/:volumeId/uploads", {
      params: VolumeParams,
      headers: {
        "content-length": Schema.optional(UploadLength),
        [Backups.UPLOAD_LENGTH_HEADER]: Schema.optional(
          UploadLength.annotate({
            description:
              "Exact archive size in bytes. Required when the client streams without Content-Length.",
          }),
        ),
      },
      payload: Backups.VolumeUpload,
      success: created(Backups.Backup),
      error: [...UpstreamRefusals, PayloadTooLarge],
    }),
    HttpApiEndpoint.post("restoreBackup", "/backups/:backupId/restore", {
      params: BackupParams,
      payload: Backups.RestoreRequest,
      success: accepted,
      error: EngineRefusals,
    }),
  )
  .middleware(Authentication) {}
