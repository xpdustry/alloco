/** Endpoint group for backup policies, backups (exports and uploads among them), and restores. */
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Backups from "../Backups.ts";
import { PayloadTooLarge } from "../Errors.ts";
import * as Ids from "../Ids.ts";
import * as Retention from "../pure/Retention.ts";
import { Authentication } from "./Authentication.ts";
import {
  EngineRefusals,
  OrgParams,
  ProjectParams,
  Refusals,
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
      description: `\`manual\` (the default) is kept until deleted. \`export\` is a copy to download, managed files left out, stored on this node and deleted ${Retention.EXPORT_KEPT_HOURS} hours after it finishes; a volume keeps only its latest.`,
    }),
  ),
};
const PolicyParams = { policyId: Ids.BackupPolicyId };

export class BackupsGroup extends HttpApiGroup.make("backups")
  .add(
    HttpApiEndpoint.get("listBackupPolicies", "/orgs/:orgId/backup-policies", {
      params: OrgParams,
      success: Backups.BackupPolicyList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("createBackupPolicy", "/orgs/:orgId/backup-policies", {
      params: OrgParams,
      payload: Backups.BackupPolicyCreate,
      success: created(Backups.BackupPolicy),
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updateBackupPolicy", "/backup-policies/:policyId", {
      params: PolicyParams,
      payload: Backups.BackupPolicyUpdate,
      success: Backups.BackupPolicy,
      error: Refusals,
    }),
    HttpApiEndpoint.delete("deleteBackupPolicy", "/backup-policies/:policyId", {
      params: PolicyParams,
      query: { replacement: Schema.optional(Ids.BackupPolicyId) },
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listBackups", "/projects/:projectId/backups", {
      params: ProjectParams,
      success: Backups.BackupList,
      error: Refusals,
    }),
    HttpApiEndpoint.get("getBackup", "/backups/:backupId", {
      params: BackupParams,
      success: Backups.BackupSnapshot,
      error: Refusals,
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
      payload: Backups.VolumeUpload,
      success: created(Backups.Backup),
      error: [...Refusals, PayloadTooLarge],
    }),
    HttpApiEndpoint.post("restoreBackup", "/backups/:backupId/restore", {
      params: BackupParams,
      payload: Backups.RestoreRequest,
      success: accepted,
      error: EngineRefusals,
    }),
  )
  .middleware(Authentication) {}
