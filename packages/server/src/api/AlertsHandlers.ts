import { Api } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import * as AlertQueries from "#ops/AlertQueries.ts";

import * as HandlerContext from "./HandlerContext.ts";
import { DEFAULT_PAGE_LIMIT } from "./OperationsHandlers.ts";
import { concealed } from "./ProblemMap.ts";

export const layer = HttpApiBuilder.group(
  Api,
  "alerts",
  Effect.fn("Alerts.handlers")(function* (handlers) {
    const { call, page, spread } = yield* HandlerContext.make;

    return handlers
      .handle("getNotifications", ({ query }) => spread(AlertQueries.notifications, query.orgId))
      .handle("listAlerts", ({ query }) =>
        page("alerts", AlertQueries.list, {
          scope: query.scope,
          state: query.state,
          before: query.before,
          limit: query.limit ?? DEFAULT_PAGE_LIMIT,
        }),
      )
      .handle("acknowledgeAlert", ({ params }) =>
        call(AlertQueries.acknowledge, params.alertId).pipe(concealed(params.alertId)),
      )
      .handle("resolveAlert", ({ params }) =>
        call(AlertQueries.resolve, params.alertId).pipe(concealed(params.alertId)),
      );
  }),
);
