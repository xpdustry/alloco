/** Endpoint group for alerts: the paged list, and acknowledging or resolving one. */
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Alerts from "../Alerts.ts";
import * as Ids from "../Ids.ts";
import { Place } from "../Runtime.ts";
import { Authentication } from "./Authentication.ts";
import { Query, Refusals } from "./Endpoints.ts";

const AlertParams = { alertId: Ids.AlertId };

export class AlertsGroup extends HttpApiGroup.make("alerts")
  .add(
    HttpApiEndpoint.get("listAlerts", "/alerts", {
      query: {
        scope: Schema.optional(Place),
        state: Schema.optional(Alerts.AlertState),
        before: Schema.optional(Ids.AlertId),
        limit: Schema.optional(Query.pageLimit),
      },
      success: Alerts.AlertList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("acknowledgeAlert", "/alerts/:alertId/acknowledge", {
      params: AlertParams,
      success: Alerts.Alert,
      error: Refusals,
    }),
    HttpApiEndpoint.post("resolveAlert", "/alerts/:alertId/resolve", {
      params: AlertParams,
      success: Alerts.Alert,
      error: Refusals,
    }),
  )
  .middleware(Authentication) {}
