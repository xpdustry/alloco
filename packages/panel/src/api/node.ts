import { queryOptions, useQueryClient } from "@tanstack/react-query";

import { toast } from "../ui/Toaster.tsx";
import { api, read, useAction, type Schemas } from "./client.ts";
import { keys } from "./keys.ts";

export const nodeIdentityQuery = queryOptions({
  queryKey: keys.nodeIdentity,
  queryFn: ({ signal }) => read(api.GET("/v1/node", { signal })),
  staleTime: 5 * 60_000,
});

export const nodeHealthQuery = queryOptions({
  queryKey: keys.nodeHealth,
  queryFn: ({ signal }) => read(api.GET("/v1/node/health", { signal })),
});

/** Every core and what is pinned to it; servers start and stop, so it is read again each minute. */
export const nodeCoresQuery = queryOptions({
  queryKey: keys.nodeCores,
  queryFn: ({ signal }) => read(api.GET("/v1/node/cores", { signal })),
  refetchInterval: 60_000,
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

const NOT_SYNCED: Record<Exclude<Schemas["GatewayStatus"]["state"], "synced">, string> = {
  unreachable: "Gateway still unreachable",
  rejected: "Gateway still rejects the configuration",
  pending: "Gateway configuration not applied yet",
};

/** Syncs the gateway, then says whether it took: only a synced gateway is "updated". */
export const useReconcileGateway = () =>
  useAction(() => read(api.POST("/v1/node/gateway/reconcile")), {
    invalidates: () => [keys.gateway, keys.nodeHealth, keys.systemStatus],
    after: (status) => {
      if (status.state === "synced") toast("success", "Gateway configuration updated");
      else toast("danger", NOT_SYNCED[status.state], status.lastError?.detail);
    },
  });

export const useSetPanelHostname = () =>
  useAction(
    (body: Schemas["PanelHostname"]) => read(api.PUT("/v1/node/gateway/panel-hostname", { body })),
    { inline: true, success: "Panel hostname saved", invalidates: () => [keys.gateway] },
  );
