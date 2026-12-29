import { HttpApiGroup, HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";

import { OperationAccepted } from "../Backups.ts";
import { TooManyRequests } from "../Errors.ts";
import * as Ids from "../Ids.ts";
import * as System from "../System.ts";
import { Authentication } from "./Authentication.ts";
import { Query, created, removed, del, get, patch, post, put } from "./Endpoints.ts";

const PersonParams = { personId: Ids.PersonId };

export class SystemGroup extends HttpApiGroup.make("system")
  .add(
    get("listPeople", "/people", { success: System.PersonList }),
    post("createPerson", "/people", {
      payload: System.PersonCreate,
      success: created(System.Person),
    }),
    patch("updatePerson", "/people/:personId", {
      params: PersonParams,
      payload: System.PersonUpdate,
      success: System.Person,
    }),
    post("resetPassword", "/people/:personId/reset-password", {
      params: PersonParams,
      payload: System.PasswordReset,
      success: removed,
    }),
    post("viewAsPerson", "/people/:personId/view", { params: PersonParams, success: removed }),
    del("revokePersonSessions", "/people/:personId/sessions", {
      params: PersonParams,
      success: removed,
    }),
    get("getSystem", "/system/status", { success: System.SystemStatus }),
    get("getSystemUpdate", "/system/update", { success: System.SystemUpdateStatus }),
    post("checkSystemUpdate", "/system/update/check", { success: System.SystemUpdateStatus }),
    post("startSystemUpdate", "/system/update", {
      payload: System.SystemUpdateStart,
      success: System.SystemUpdateStarted.pipe(HttpApiSchema.status(202)),
    }),
    post("restartSystem", "/system/restart", {
      success: System.SystemRestartStarted.pipe(HttpApiSchema.status(202)),
    }),
    get("getNodeSettings", "/system/settings", { success: System.NodeSettings }),
    patch("updateNodeSettings", "/system/settings", {
      payload: System.NodeSettingsUpdate,
      success: System.NodeSettings,
    }),
    get("readSystemLogs", "/system/logs", {
      query: {
        limit: Schema.optional(
          Query.logLimit.annotate({
            description: "Max lines per page (default 100).",
          }),
        ),
        levels: Schema.optional(
          Query.logLevels.annotate({
            description: "Comma-separated levels (e.g. `INFO,WARN`; default all).",
          }),
        ),
        search: Schema.optional(
          Schema.String.annotate({
            description: "Case-insensitive substring match.",
          }),
        ),
        before: Schema.optional(System.SystemLogCursor),
      },
      success: System.SystemLogsResponse,
    }),
    get("getBuildSettings", "/system/builds", { success: System.RevisedBuildSettings }),
    put("updateBuildSettings", "/system/builds", {
      payload: System.RevisedBuildSettings,
      success: System.RevisedBuildSettings,
    }),
    del("clearBuildCache", "/system/builds/cache", {
      success: OperationAccepted.pipe(HttpApiSchema.status(202)),
    }),
    get("getStartSettings", "/system/starts", { success: System.RevisedStartSettings }),
    put("updateStartSettings", "/system/starts", {
      payload: System.RevisedStartSettings,
      success: System.RevisedStartSettings,
    }),
    get("getDockerHubCredential", "/system/registry/docker-hub", {
      success: System.DockerHubCredential,
    }),
    put("updateDockerHubCredential", "/system/registry/docker-hub", {
      payload: System.DockerHubCredentialUpdate,
      success: System.DockerHubCredential,
    }),
    get("listSystemBackups", "/system/backups", { success: System.SystemBackupList }),
    post("createSystemBackup", "/system/backups", {
      success: System.SystemBackup.pipe(HttpApiSchema.status(201)),
    }),
    del("deleteSystemBackup", "/system/backups/:backupId", {
      params: { backupId: Ids.SystemBackupId },
      success: HttpApiSchema.NoContent,
    }),
    get("getOffsiteBackups", "/system/backups/offsite", { success: System.OffsiteBackups }),
    get("listOffsiteBackups", "/system/backups/offsite/copies", {
      success: System.SystemBackupList,
    }),
    post("testOffsiteBackups", "/system/backups/offsite/test", { success: System.OffsiteTest }),
    get("getMasterKey", "/system/master-key", { success: System.MasterKeyStatus }),
    post("exportMasterKey", "/system/master-key/export", {
      payload: System.MasterKeyExport,
      success: System.MasterKey,
      error: TooManyRequests,
    }),
    post("confirmMasterKey", "/system/master-key/confirm", {
      payload: System.MasterKeyConfirm,
      success: System.MasterKeyStatus,
    }),
  )
  .middleware(Authentication) {}
