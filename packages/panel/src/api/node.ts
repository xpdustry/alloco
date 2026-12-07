import { queryOptions, useQueryClient } from "@tanstack/react-query";

import { api, isApprovalPending, read, useAction, type Schemas } from "./client.ts";
import { keys } from "./keys.ts";

export const nodeIdentityQuery = queryOptions({
  queryKey: keys.nodeIdentity,
  queryFn: ({ signal }) => read(api.GET("/v1/node", { signal })),
  staleTime: 5 * 60_000,
});

export const nodeHealthQuery = queryOptions({
  queryKey: keys.nodeHealth,
  queryFn: async ({ signal }) => {
    const answer = await read(api.GET("/v1/node/health", { signal }));
    // Only an agent token's read waits for approval; the panel always reads as a person.
    if (isApprovalPending(answer)) throw new Error("Node health is waiting for approval.");
    return answer;
  },
});

export const observedAt = (check: Schemas["NodeHealthCheck"]) => check.ranAt;

export const useRecheckHealth = () => {
  const client = useQueryClient();
  return useAction(() => read(api.POST("/v1/node/health/recheck")), {
    success: "Health checks updated",
    after: (report) => {
      if ("checks" in report) {
        client.setQueryData(keys.nodeHealth, (old) =>
          old === undefined ? old : { ...old, report },
        );
      }
    },
  });
};

export const gatewayQuery = queryOptions({
  queryKey: keys.gateway,
  queryFn: ({ signal }) => read(api.GET("/v1/node/gateway", { signal })),
  refetchInterval: 30_000,
});

export const useReconcileGateway = () =>
  useAction(() => read(api.POST("/v1/node/gateway/reconcile")), {
    success: "Gateway configuration updated",
    invalidates: () => [keys.gateway, keys.nodeHealth],
  });

export const useSetPanelHostname = () =>
  useAction(
    (hostname: string | null) =>
      read(api.PUT("/v1/node/gateway/panel-hostname", { body: { hostname } })),
    { inline: true, success: "Panel hostname saved", invalidates: () => [keys.gateway] },
  );
