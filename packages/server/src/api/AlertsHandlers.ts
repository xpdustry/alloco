import { Api } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { AlertQueries } from "#ops/AlertQueries.ts";

import { call } from "./HandlerContext.ts";
import { DEFAULT_PAGE_LIMIT } from "./OperationsHandlers.ts";
import { concealed } from "./ProblemMap.ts";

export const layer = HttpApiBuilder.group(
  Api,
  "alerts",
  Effect.fn("Alerts.handlers")(function* (handlers) {
    const alerts = yield* AlertQueries;

    return handlers
      .handle("getNotifications", ({ query }) =>
        call(alerts.notifications, query.orgId).pipe(
          Effect.map(({ cursor, value }) => ({ cursor, ...value })),
        ),
      )
      .handle("listAlerts", ({ query }) =>
        call(alerts.list, {
          scope: query.scope,
          state: query.state,
          before: query.before,
          limit: query.limit ?? DEFAULT_PAGE_LIMIT,
        }).pipe(
          Effect.map(({ cursor, value }) => ({
            cursor,
            alerts: value.items,
            nextBefore: value.nextBefore,
          })),
        ),
      )
      .handle("acknowledgeAlert", ({ params }) =>
        call(alerts.acknowledge, params.alertId).pipe(concealed(params.alertId)),
      )
      .handle("resolveAlert", ({ params }) =>
        call(alerts.resolve, params.alertId).pipe(concealed(params.alertId)),
      );
  }),
);
