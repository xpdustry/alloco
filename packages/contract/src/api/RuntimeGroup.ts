/** Endpoint group for power actions, unit metrics, recipe runs, organisation usage, and node rechecks. */
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Catalog from "../Catalog.ts";
import * as Ids from "../Ids.ts";
import * as Runtime from "../Runtime.ts";
import { Authentication } from "./Authentication.ts";
import { EngineRefusals, OrgParams, Query, Refusals, UnitParams, accepted } from "./Endpoints.ts";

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
    // Asks the registry for the unit's image tag again with the organisation's credentials, and
    // restarts the unit on the digest it names now when that moved (or with `force`).
    HttpApiEndpoint.post("redeployUnit", "/units/:unitId/actions/redeploy", {
      params: UnitParams,
      payload: Runtime.RedeployRequest,
      success: Runtime.RedeployResult,
      error: EngineRefusals,
    }),
    // Runs the unit's recipe install steps onto prepared volumes while stopping other writers.
    // The server's image tag is asked at its registry again, and the server restarts on what it
    // names; the same holds for update and reinstall.
    HttpApiEndpoint.post("runInstall", "/units/:unitId/actions/install", {
      params: UnitParams,
      success: accepted,
      error: EngineRefusals,
    }),
    // Like install, preceded by a verified safety backup of each writable volume.
    HttpApiEndpoint.post("runUpdate", "/units/:unitId/actions/update", {
      params: UnitParams,
      success: accepted,
      error: EngineRefusals,
    }),
    // Like update, removing the recipe's wipe set before running reinstall steps.
    HttpApiEndpoint.post("runReinstall", "/units/:unitId/actions/reinstall", {
      params: UnitParams,
      success: accepted,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.post("cancelUnitWait", "/units/:unitId/actions/cancel-wait", {
      params: UnitParams,
      success: Runtime.PowerActionResult,
      error: Refusals,
    }),
    HttpApiEndpoint.get("getUnitMetrics", "/units/:unitId/metrics", {
      params: UnitParams,
      query: { since: Schema.optional(Schema.DateTimeUtcFromString) },
      success: Runtime.UnitMetricsSnapshot,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listUnitRuns", "/units/:unitId/runs", {
      params: UnitParams,
      query: {
        before: Schema.optional(Ids.RunId),
        limit: Schema.optional(Query.pageLimit),
      },
      success: Runtime.UnitRunList,
      error: Refusals,
    }),
    HttpApiEndpoint.get("readRunLogs", "/units/:unitId/runs/:runId/logs", {
      params: { ...UnitParams, runId: Ids.RunId },
      query: { limit: Schema.optional(Query.outputLimit) },
      success: Runtime.RunLogs,
      error: Refusals,
    }),
    HttpApiEndpoint.get("getOrganisationUsage", "/orgs/:orgId/usage", {
      params: OrgParams,
      success: Runtime.OrganisationUsageSnapshot,
      error: Refusals,
    }),
    HttpApiEndpoint.post("recheckNodeHealth", "/node/health/recheck", {
      success: Catalog.NodeHealthReport,
      error: EngineRefusals,
    }),
  )
  .middleware(Authentication) {}
