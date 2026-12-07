/** Cross-organisation server shares. Mutations drop capability checks immediately ahead of SSE rights.changed. */
import { queryOptions } from "@tanstack/react-query";

import { api, read, send, useAction, type Schemas } from "./client.ts";
import { keys, roots } from "./keys.ts";

export const orgSharesQuery = (org: string) =>
  queryOptions({
    queryKey: keys.shares(org),
    queryFn: ({ signal }) =>
      read(api.GET("/v1/orgs/{orgId}/shares", { params: { path: { orgId: org } }, signal })),
  });

const CHANGED = [roots.shares, roots.checks] as const;

export const useCreateShare = () =>
  useAction((share: Schemas["ShareCreate"]) => send(api.POST("/v1/shares", { body: share })), {
    inline: true,
    success: "Share created",
    invalidates: () => CHANGED,
  });

export const useRevokeShare = () =>
  useAction(
    (share: string) =>
      send(api.DELETE("/v1/shares/{shareId}", { params: { path: { shareId: share } } })),
    { inline: true, success: "Share revoked", invalidates: () => CHANGED },
  );
