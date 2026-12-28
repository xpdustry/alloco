import { Alerts, AlertsGroup, Ids, Undeclared } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpApi, HttpApiClient, HttpApiMiddleware } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Query, UiHttpApi } from "effect/ui";

import { lasting } from "../api/Mutations.ts";
import { ServerClient } from "../api/ServerApi.ts";
import { PowerUnit } from "../api/serverCommands.ts";
import { live, tracked } from "../api/tracked.ts";
import { PAGE_SIZE, trackedPages } from "../operations/trackedPages.ts";
import { Problem, problemOf } from "../ui/problem.ts";

class AlertsApi extends HttpApi.make("alloco")
  .add(AlertsGroup)
  .prefix("/v1")
  .middleware(HttpApiMiddleware.ProblemDetails)
  .middleware(Undeclared)
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" }) {}

class AlertsClient extends Context.Service<AlertsClient, HttpApiClient.ForApi<typeof AlertsApi>>()(
  "panel/AlertsClient",
) {
  static readonly layer = Layer.effect(AlertsClient, HttpApiClient.make(AlertsApi));
}

const contract = { api: AlertsApi, client: AlertsClient, group: "alerts" } as const;

export class GetNotifications extends UiHttpApi.QueryService<GetNotifications>()(
  "panel/GetNotifications",
  {
    ...contract,
    endpoint: "getNotifications",
    ...live,
  },
) {
  static readonly layerLive = tracked(GetNotifications, {
    shape: "list",
    topics: ["alert", "operation"],
    ids: ({ alerts, operations }) => [...alerts, ...operations].map(({ id }) => id),
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(GetNotifications.layer));
}

export const notificationsQuery = {
  query: GetNotifications,
  args: ({ props: { orgId } }: { readonly props: { readonly orgId: Ids.OrgId | null } }) => ({
    query: orgId === null ? {} : { orgId },
  }),
} as const;

export class ListAlerts extends Query.InfiniteService<ListAlerts>()("panel/ListAlerts", {
  args: { scope: Schema.NullOr(Alerts.AlertScope), state: Alerts.AlertState },
  page: Alerts.AlertList,
  items: (page) => page.alerts,
  key: (alert) => alert.id,
  error: Problem,
  cursor: Ids.AlertId,
  next: (page) => Option.fromNullishOr(page.nextBefore),
  ...live,
}) {
  static readonly layerLive = trackedPages(
    ListAlerts,
    ["alert"],
    Effect.map(
      AlertsClient,
      (client) =>
        ({ scope, state }, before) =>
          client.alerts
            .listAlerts({
              query: {
                state,
                limit: PAGE_SIZE,
                ...(scope === null ? {} : { scope }),
                ...(before === undefined ? {} : { before }),
              },
            })
            .pipe(Effect.mapError(problemOf)),
    ),
  );
}

export class AcknowledgeAlert extends UiHttpApi.CommandService<AcknowledgeAlert>()(
  "panel/AcknowledgeAlert",
  { ...contract, endpoint: "acknowledgeAlert" },
) {
  static readonly layerLasting = lasting(AcknowledgeAlert, () => ({
    done: "Notification acknowledged",
    refused: "Could not acknowledge the notification",
    invalidates: [ListAlerts, GetNotifications],
  })).pipe(Layer.provide(AcknowledgeAlert.layer));
}

export class ResolveAlert extends UiHttpApi.CommandService<ResolveAlert>()("panel/ResolveAlert", {
  ...contract,
  endpoint: "resolveAlert",
}) {
  static readonly layerLasting = lasting(ResolveAlert, () => ({
    done: "Notification resolved",
    refused: "Could not resolve the notification",
    invalidates: [ListAlerts, GetNotifications],
  })).pipe(Layer.provide(ResolveAlert.layer));
}

export const alertsLayer = Layer.mergeAll(
  GetNotifications.layerLive,
  ListAlerts.layerLive,
  AcknowledgeAlert.layerLasting,
  ResolveAlert.layerLasting,
  PowerUnit.layerLasting,
).pipe(Layer.provide(Layer.merge(AlertsClient.layer, ServerClient.layer)));
