import { HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Catalog from "../Catalog.ts";
import { EngineOffline } from "../Errors.ts";
import * as Ids from "../Ids.ts";
import * as Runtime from "../Runtime.ts";
import * as Sources from "../Sources.ts";
import { Authentication } from "./Authentication.ts";
import { OrgParams, UnitParams, Query, accepted, get, idList, post } from "./Endpoints.ts";

export class RuntimeGroup extends HttpApiGroup.make("runtime")
  .add(
    post("startUnit", "/units/:unitId/actions/start", {
      params: UnitParams,
      success: Runtime.PowerActionResult,
      error: EngineOffline,
    }),
    post("stopUnit", "/units/:unitId/actions/stop", {
      params: UnitParams,
      success: Runtime.PowerActionResult,
      error: EngineOffline,
    }),
    post("restartUnit", "/units/:unitId/actions/restart", {
      params: UnitParams,
      success: Runtime.PowerActionResult,
      error: EngineOffline,
    }),
    get("getUnitSource", "/units/:unitId/source", {
      params: UnitParams,
      success: Sources.UnitSourceSnapshot,
    }),
    post("deployUnit", "/units/:unitId/actions/deploy", {
      params: UnitParams,
      payload: Sources.DeployRequest,
      success: Sources.DeployResult,
      error: EngineOffline,
    }),
    post("runInstall", "/units/:unitId/actions/install", {
      params: UnitParams,
      success: accepted,
      error: EngineOffline,
    }),
    post("runUpdate", "/units/:unitId/actions/update", {
      params: UnitParams,
      success: accepted,
      error: EngineOffline,
    }),
    post("runReinstall", "/units/:unitId/actions/reinstall", {
      params: UnitParams,
      success: accepted,
      error: EngineOffline,
    }),
    post("cancelUnitWait", "/units/:unitId/actions/cancel-wait", {
      params: UnitParams,
      success: Runtime.PowerActionResult,
      error: EngineOffline,
    }),
    get("getUnitMetrics", "/units/:unitId/metrics", {
      params: UnitParams,
      query: { since: Schema.optional(Schema.DateTimeUtcFromString) },
      success: Runtime.UnitMetricsSnapshot,
    }),
    get("listUnitRuns", "/units/:unitId/runs", {
      params: UnitParams,
      query: { before: Schema.optional(Ids.RunId), limit: Schema.optional(Query.pageLimit) },
      success: Runtime.UnitRunList,
    }),
    get("readRunLogs", "/units/:unitId/runs/:runId/logs", {
      params: { ...UnitParams, runId: Ids.RunId },
      query: { limit: Schema.optional(Query.outputLimit) },
      success: Runtime.RunLogs,
    }),
    get("getOrganisationUsage", "/orgs/:orgId/usage", {
      params: OrgParams,
      success: Runtime.OrganisationUsageSnapshot,
    }),
    get("getOrganisationUsages", "/usages", {
      query: { orgIds: idList(Ids.OrgId) },
      success: Runtime.OrganisationUsageList,
    }),
    post("recheckNodeHealth", "/node/health/recheck", {
      success: Catalog.NodeHealthReport,
      error: EngineOffline,
    }),
  )
  .middleware(Authentication) {}
