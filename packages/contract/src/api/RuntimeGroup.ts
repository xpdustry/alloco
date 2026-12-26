import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Catalog from "../Catalog.ts";
import * as Ids from "../Ids.ts";
import * as Runtime from "../Runtime.ts";
import * as Sources from "../Sources.ts";
import { Authentication } from "./Authentication.ts";
import {
  EngineRefusals,
  OrgParams,
  Query,
  SharedRefusals,
  UnitParams,
  accepted,
} from "./Endpoints.ts";

export class RuntimeGroup extends HttpApiGroup.make("runtime")
  .add(
    HttpApiEndpoint.post("startUnit", "/units/:unitId/actions/start", {
      params: UnitParams,
      success: Runtime.PowerActionResult,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.post("stopUnit", "/units/:unitId/actions/stop", {
      params: UnitParams,
      success: Runtime.PowerActionResult,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.post("restartUnit", "/units/:unitId/actions/restart", {
      params: UnitParams,
      success: Runtime.PowerActionResult,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.get("getUnitSource", "/units/:unitId/source", {
      params: UnitParams,
      success: Sources.UnitSourceSnapshot,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("deployUnit", "/units/:unitId/actions/deploy", {
      params: UnitParams,
      payload: Sources.DeployRequest,
      success: Sources.DeployResult,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.post("runInstall", "/units/:unitId/actions/install", {
      params: UnitParams,
      success: accepted,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.post("runUpdate", "/units/:unitId/actions/update", {
      params: UnitParams,
      success: accepted,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.post("runReinstall", "/units/:unitId/actions/reinstall", {
      params: UnitParams,
      success: accepted,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.post("cancelUnitWait", "/units/:unitId/actions/cancel-wait", {
      params: UnitParams,
      success: Runtime.PowerActionResult,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.get("getUnitMetrics", "/units/:unitId/metrics", {
      params: UnitParams,
      query: { since: Schema.optional(Schema.DateTimeUtcFromString) },
      success: Runtime.UnitMetricsSnapshot,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("listUnitRuns", "/units/:unitId/runs", {
      params: UnitParams,
      query: {
        before: Schema.optional(Ids.RunId),
        limit: Schema.optional(Query.pageLimit),
      },
      success: Runtime.UnitRunList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("readRunLogs", "/units/:unitId/runs/:runId/logs", {
      params: { ...UnitParams, runId: Ids.RunId },
      query: { limit: Schema.optional(Query.outputLimit) },
      success: Runtime.RunLogs,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getOrganisationUsage", "/orgs/:orgId/usage", {
      params: OrgParams,
      success: Runtime.OrganisationUsageSnapshot,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("recheckNodeHealth", "/node/health/recheck", {
      success: Catalog.NodeHealthReport,
      error: EngineRefusals,
    }),
  )
  .middleware(Authentication) {}
