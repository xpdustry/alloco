import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";

import { OperationAccepted } from "../Backups.ts";
import { TooManyRequests } from "../Errors.ts";
import * as Ids from "../Ids.ts";
import * as System from "../System.ts";
import { Authentication } from "./Authentication.ts";
import { Query, SharedRefusals, UpstreamRefusals, created, removed } from "./Endpoints.ts";

const PersonParams = { personId: Ids.PersonId };

export class SystemGroup extends HttpApiGroup.make("system")
  .add(
    HttpApiEndpoint.get("listPeople", "/people", {
      success: System.PersonList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("createPerson", "/people", {
      payload: System.PersonCreate,
      success: created(System.Person),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.patch("updatePerson", "/people/:personId", {
      params: PersonParams,
      payload: System.PersonUpdate,
      success: System.Person,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("resetPassword", "/people/:personId/reset-password", {
      params: PersonParams,
      payload: System.PasswordReset,
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("viewAsPerson", "/people/:personId/view", {
      params: PersonParams,
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("revokePersonSessions", "/people/:personId/sessions", {
      params: PersonParams,
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getSystem", "/system/status", {
      success: System.SystemStatus,
      error: UpstreamRefusals,
    }),
    HttpApiEndpoint.get("getSystemUpdate", "/system/update", {
      success: System.SystemUpdateStatus,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("checkSystemUpdate", "/system/update/check", {
      success: System.SystemUpdateStatus,
      error: UpstreamRefusals,
    }),
    HttpApiEndpoint.post("startSystemUpdate", "/system/update", {
      payload: System.SystemUpdateStart,
      success: System.SystemUpdateStarted.pipe(HttpApiSchema.status(202)),
      error: UpstreamRefusals,
    }),
    HttpApiEndpoint.post("restartSystem", "/system/restart", {
      success: System.SystemRestartStarted.pipe(HttpApiSchema.status(202)),
      error: UpstreamRefusals,
    }),
    HttpApiEndpoint.get("getNodeSettings", "/system/settings", {
      success: System.NodeSettings,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.patch("updateNodeSettings", "/system/settings", {
      payload: System.NodeSettingsUpdate,
      success: System.NodeSettings,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("readSystemLogs", "/system/logs", {
      query: {
        limit: Schema.optional(
          Query.logLimit.annotate({
            description: "Maximum lines returned per page. Defaults to 100.",
          }),
        ),
        levels: Schema.optional(
          Query.logLevels.annotate({
            description:
              "Comma-separated severity buckets to include (for example `INFO,WARN`). Defaults to all.",
          }),
        ),
        search: Schema.optional(
          Schema.String.annotate({
            description:
              "Case-insensitive substring matched against log message, annotations, cause, or raw line.",
          }),
        ),
        before: Schema.optional(System.SystemLogCursor),
      },
      success: System.SystemLogsResponse,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getBuildSettings", "/system/builds", {
      success: System.RevisedBuildSettings,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.put("updateBuildSettings", "/system/builds", {
      payload: System.RevisedBuildSettings,
      success: System.RevisedBuildSettings,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("clearBuildCache", "/system/builds/cache", {
      success: OperationAccepted.pipe(HttpApiSchema.status(202)),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getStartSettings", "/system/starts", {
      success: System.RevisedStartSettings,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.put("updateStartSettings", "/system/starts", {
      payload: System.RevisedStartSettings,
      success: System.RevisedStartSettings,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getDockerHubCredential", "/system/registry/docker-hub", {
      success: System.DockerHubCredential,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.put("updateDockerHubCredential", "/system/registry/docker-hub", {
      payload: System.DockerHubCredentialUpdate,
      success: System.DockerHubCredential,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("listSystemBackups", "/system/backups", {
      success: System.SystemBackupList,
      error: UpstreamRefusals,
    }),
    HttpApiEndpoint.post("createSystemBackup", "/system/backups", {
      success: System.SystemBackup.pipe(HttpApiSchema.status(201)),
      error: UpstreamRefusals,
    }),
    HttpApiEndpoint.delete("deleteSystemBackup", "/system/backups/:backupId", {
      params: { backupId: Ids.SystemBackupId },
      success: HttpApiSchema.NoContent,
      error: UpstreamRefusals,
    }),
    HttpApiEndpoint.get("getOffsiteBackups", "/system/backups/offsite", {
      success: System.OffsiteBackups,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("listOffsiteBackups", "/system/backups/offsite/copies", {
      success: System.SystemBackupList,
      error: UpstreamRefusals,
    }),
    HttpApiEndpoint.post("testOffsiteBackups", "/system/backups/offsite/test", {
      success: System.OffsiteTest,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getMasterKey", "/system/master-key", {
      success: System.MasterKeyStatus,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("exportMasterKey", "/system/master-key/export", {
      payload: System.MasterKeyExport,
      success: System.MasterKey,
      error: [...SharedRefusals, TooManyRequests],
    }),
    HttpApiEndpoint.post("confirmMasterKey", "/system/master-key/confirm", {
      payload: System.MasterKeyConfirm,
      success: System.MasterKeyStatus,
      error: SharedRefusals,
    }),
  )
  .middleware(Authentication) {}
