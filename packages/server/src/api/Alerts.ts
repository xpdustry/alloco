import { Api } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { AlertQueries } from "#ops/AlertQueries.ts";

import { asCaller } from "./Callers.ts";
import { DEFAULT_PAGE_LIMIT } from "./Operations.ts";
import { concealed, problems } from "./ProblemMap.ts";

export const layer = HttpApiBuilder.group(
  Api,
  "alerts",
  Effect.fn("Alerts.handlers")(function* (handlers) {
    const alerts = yield* AlertQueries;

    return handlers
      .handle("listAlerts", ({ query }) =>
        asCaller((principal) =>
          problems(
            alerts.list(principal, {
              scope: query.scope,
              state: query.state,
              before: query.before,
              limit: query.limit ?? DEFAULT_PAGE_LIMIT,
            }),
          ).pipe(
            Effect.map(({ cursor, value }) => ({
              cursor,
              alerts: value.items,
              nextBefore: value.nextBefore,
            })),
          ),
        ),
      )
      .handle("acknowledgeAlert", ({ params }) =>
        asCaller((principal) =>
          problems(alerts.acknowledge(principal, params.alertId)).pipe(concealed(params.alertId)),
        ),
      )
      .handle("resolveAlert", ({ params }) =>
        asCaller((principal) =>
          problems(alerts.resolve(principal, params.alertId)).pipe(concealed(params.alertId)),
        ),
      );
  }),
);
