/** Endpoint group for Node People, System, and Logs: accounts, `alloco.db` backups, node state, updates, and server logs. */
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Ids from "../Ids.ts";
import * as System from "../System.ts";
import { Authentication } from "./Authentication.ts";
import { Query, Refusals, UpstreamRefusals, created, removed } from "./Endpoints.ts";

const PersonParams = { personId: Ids.PersonId };

/**
 * The node's own endpoints: people take Access on the `node` scope, the rest the Node category
 * there, for a person and for a token alike. Backup routes return `unavailable` when the backup
 * directory is inaccessible.
 */
export class SystemGroup extends HttpApiGroup.make("system")
  .add(
    HttpApiEndpoint.get("listPeople", "/people", {
      success: System.PersonList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("createPerson", "/people", {
      payload: System.PersonCreate,
      success: created(System.Person),
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updatePerson", "/people/:personId", {
      params: PersonParams,
      payload: System.PersonUpdate,
      success: System.Person,
      error: Refusals,
    }),
    HttpApiEndpoint.post("resetPassword", "/people/:personId/reset-password", {
      params: PersonParams,
      payload: System.PasswordReset,
      success: removed,
      error: Refusals,
    }),
    // The caller's session sees the node as this person, read-only, until `DELETE /me/view` or an
    // hour passes.
    HttpApiEndpoint.post("viewAsPerson", "/people/:personId/view", {
      params: PersonParams,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.delete("revokePersonSessions", "/people/:personId/sessions", {
      params: PersonParams,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("getSystem", "/system/status", {
      success: System.SystemStatus,
      error: UpstreamRefusals,
    }),
    HttpApiEndpoint.get("getSystemUpdate", "/system/update", {
      success: System.SystemUpdateStatus,
      error: Refusals,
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
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updateNodeSettings", "/system/settings", {
      payload: System.NodeSettingsUpdate,
      success: System.NodeSettings,
      error: Refusals,
    }),
    HttpApiEndpoint.get("readSystemLogs", "/system/logs", {
      query: {
        limit: Schema.optional(
          Query.logLimit.annotate({ description: "Lines a page holds: 100 unless asked." }),
        ),
        levels: Schema.optional(
          Query.logLevels.annotate({
            description: "The severity buckets kept, as `INFO,WARN`: every one unless asked.",
          }),
        ),
        search: Schema.optional(
          Schema.String.annotate({
            description:
              "Kept only where the line's message, annotations, cause or text holds it, case aside.",
          }),
        ),
        before: Schema.optional(System.SystemLogCursor),
      },
      success: System.SystemLogsResponse,
      error: Refusals,
    }),
    HttpApiEndpoint.get("getBuildSettings", "/system/builds", {
      success: System.RevisedBuildSettings,
      error: Refusals,
    }),
    HttpApiEndpoint.put("updateBuildSettings", "/system/builds", {
      payload: System.RevisedBuildSettings,
      success: System.RevisedBuildSettings,
      error: Refusals,
    }),
    HttpApiEndpoint.get("getStartSettings", "/system/starts", {
      success: System.RevisedStartSettings,
      error: Refusals,
    }),
    HttpApiEndpoint.put("updateStartSettings", "/system/starts", {
      payload: System.RevisedStartSettings,
      success: System.RevisedStartSettings,
      error: Refusals,
    }),
    HttpApiEndpoint.get("getDockerHubCredential", "/system/registry/docker-hub", {
      success: System.DockerHubCredential,
      error: Refusals,
    }),
    HttpApiEndpoint.put("updateDockerHubCredential", "/system/registry/docker-hub", {
      payload: System.DockerHubCredentialUpdate,
      success: System.DockerHubCredential,
      error: Refusals,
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
  )
  .middleware(Authentication) {}
