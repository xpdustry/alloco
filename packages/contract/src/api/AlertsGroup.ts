import { HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Alerts from "../Alerts.ts";
import * as Ids from "../Ids.ts";
import { Authentication } from "./Authentication.ts";
import { Query, get, post } from "./Endpoints.ts";

const AlertParams = { alertId: Ids.AlertId };

export class AlertsGroup extends HttpApiGroup.make("alerts")
  .add(
    get("getNotifications", "/notifications", {
      query: { orgId: Schema.optional(Ids.OrgId) },
      success: Alerts.Notifications,
    }),
    get("listAlerts", "/alerts", {
      query: {
        scope: Schema.optional(Alerts.AlertScope),
        state: Schema.optional(Alerts.AlertState),
        before: Schema.optional(Ids.AlertId),
        limit: Schema.optional(Query.pageLimit),
      },
      success: Alerts.AlertList,
    }),
    post("acknowledgeAlert", "/alerts/:alertId/acknowledge", {
      params: AlertParams,
      success: Alerts.Alert,
    }),
    post("resolveAlert", "/alerts/:alertId/resolve", {
      params: AlertParams,
      success: Alerts.Alert,
    }),
  )
  .middleware(Authentication) {}
