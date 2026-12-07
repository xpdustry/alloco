/** Endpoint group for power actions, unit metrics, recipe runs, organisation usage, and node rechecks. */
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Catalog from "../Catalog.ts";
import * as Ids from "../Ids.ts";
import * as Runtime from "../Runtime.ts";
import { Authentication } from "./Authentication.ts";
import {
  EngineRefusals,
  Approved,
  OrgParams,
  Query,
  Refusals,
  UnitParams,
  accepted,
  changed,
} from "./Endpoints.ts";

export class RuntimeGroup extends HttpApiGroup.make("runtime")
  .add(
    HttpApiEndpoint.post("startUnit", "/units/:unitId/actions/start", {
      params: UnitParams,
      headers: Approved,
      success: changed(Runtime.PowerActionResult),
      error: EngineRefusals,
    }),
    HttpApiEndpoint.post("stopUnit", "/units/:unitId/actions/stop", {
      params: UnitParams,
      headers: Approved,
      success: changed(Runtime.PowerActionResult),
      error: EngineRefusals,
    }),
    HttpApiEndpoint.post("restartUnit", "/units/:unitId/actions/restart", {
      params: UnitParams,
      headers: Approved,
      success: changed(Runtime.PowerActionResult),
      error: EngineRefusals,
    }),
    // Runs the unit's recipe install steps onto prepared volumes while stopping other writers.
    HttpApiEndpoint.post("runInstall", "/units/:unitId/actions/install", {
      params: UnitParams,
      headers: Approved,
      success: accepted,
      error: EngineRefusals,
    }),
    // Like install, preceded by a verified safety backup of each writable volume.
    HttpApiEndpoint.post("runUpdate", "/units/:unitId/actions/update", {
      params: UnitParams,
      headers: Approved,
      success: accepted,
      error: EngineRefusals,
    }),
    // Like update, removing the recipe's wipe set before running reinstall steps.
    HttpApiEndpoint.post("runReinstall", "/units/:unitId/actions/reinstall", {
      params: UnitParams,
      headers: Approved,
      success: accepted,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.post("cancelUnitWait", "/units/:unitId/actions/cancel-wait", {
      params: UnitParams,
      headers: Approved,
      success: changed(Runtime.PowerActionResult),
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
      headers: Approved,
      success: changed(Catalog.NodeHealthReport),
      error: EngineRefusals,
    }),
  )
  .middleware(Authentication) {}
