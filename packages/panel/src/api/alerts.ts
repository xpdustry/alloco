/** Open alerts on a place, and acknowledging or resolving one. SSE `alert.changed` refetches them (api/events.ts). */
import { queryOptions } from "@tanstack/react-query";

import { api, read, send, useAction } from "./client.ts";
import { keys, roots } from "./keys.ts";

/** The node caps a page at 200; a place with more open alerts than that has bigger problems. */
const OPEN_LIMIT = "200";

export const openAlertsQuery = (scope: string) =>
  queryOptions({
    queryKey: keys.alerts(scope),
    queryFn: ({ signal }) =>
      read(
        api.GET("/v1/alerts", {
          params: { query: { scope, state: "open", limit: OPEN_LIMIT } },
          signal,
        }),
      ),
  });

const CHANGED = [roots.alerts] as const;

export const useAcknowledgeAlert = () =>
  useAction(
    (alert: string) =>
      send(api.POST("/v1/alerts/{alertId}/acknowledge", { params: { path: { alertId: alert } } })),
    { success: "Acknowledged", invalidates: () => CHANGED },
  );

export const useResolveAlert = () =>
  useAction(
    (alert: string) =>
      send(api.POST("/v1/alerts/{alertId}/resolve", { params: { path: { alertId: alert } } })),
    { success: "Resolved", invalidates: () => CHANGED },
  );
