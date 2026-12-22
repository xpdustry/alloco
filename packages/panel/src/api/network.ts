import { infiniteQueryOptions, keepPreviousData, type QueryClient } from "@tanstack/react-query";

import { api, read, readQuery, send, useAction, type Schemas } from "./client.ts";
import { keys, roots } from "./keys.ts";
import type { Based } from "./seen.ts";

/** Updates a port's public binding in place, preserving its ID so linked domains remain attached. */
export const useUpdatePort = (unit: string) =>
  useAction(
    ({ portId, hostPort }: { readonly portId: string; readonly hostPort: number | null }) =>
      send(
        api.PATCH("/v1/units/{unitId}/ports/{portId}", {
          params: { path: { unitId: unit, portId } },
          body: { hostPort },
        }),
      ),
    { inline: true, success: "Port saved", invalidates: () => [roots.ports, keys.domains(unit)] },
  );

export const useSetPortRanges = (org: string) =>
  useAction(
    (body: Based<Schemas["PortRangesSet"]>) =>
      send(
        api.PUT("/v1/orgs/{orgId}/port-ranges", {
          params: { path: { orgId: org } },
          body,
        }),
      ),
    { inline: true, success: "Port ranges saved", invalidates: () => [roots.orgs] },
  );

export const domainsQuery = (unit: string) =>
  readQuery(keys.domains(unit), (signal) =>
    api.GET("/v1/units/{unitId}/domains", { params: { path: { unitId: unit } }, signal }),
  );

export const useClaimDomain = (unit: string) =>
  useAction(
    (claim: Schemas["DomainClaim"]) =>
      send(
        api.POST("/v1/units/{unitId}/domains", {
          params: { path: { unitId: unit } },
          body: claim,
        }),
      ),
    { inline: true, success: "Domain claimed", invalidates: () => [keys.domains(unit)] },
  );

export const useReleaseDomain = (unit: string) =>
  useAction(
    (domainId: string) =>
      send(
        api.DELETE("/v1/units/{unitId}/domains/{domainId}", {
          params: { path: { unitId: unit, domainId } },
        }),
      ),
    { success: "Domain released", invalidates: () => [keys.domains(unit)] },
  );

export const useRetryDomain = (unit: string) =>
  useAction(
    (domainId: string) =>
      send(
        api.POST("/v1/units/{unitId}/domains/{domainId}/retry", {
          params: { path: { unitId: unit, domainId } },
        }),
      ),
    { success: "Domain check queued", invalidates: () => [keys.domains(unit)] },
  );

export const useUpdateDomain = (unit: string, mode: "dialog" | "primary" = "dialog") =>
  useAction(
    ({
      domainId,
      update,
    }: {
      readonly domainId: string;
      readonly update: Schemas["DomainUpdate"];
    }) =>
      send(
        api.PATCH("/v1/units/{unitId}/domains/{domainId}", {
          params: { path: { unitId: unit, domainId } },
          body: update,
        }),
      ),
    {
      inline: mode === "dialog",
      success: mode === "primary" ? "Primary domain changed" : "Domain saved",
      invalidates: () =>
        mode === "primary" ? [keys.domains(unit), roots.units] : [keys.domains(unit)],
    },
  );

/** Asks DNS again now, and re-syncs records alloco keeps at Cloudflare. */
export const useCheckDomain = (unit: string) =>
  useAction(
    (domainId: string) =>
      read(
        api.POST("/v1/units/{unitId}/domains/{domainId}/retry", {
          params: { path: { unitId: unit, domainId } },
        }),
      ),
    { inline: true, invalidates: () => [keys.domains(unit)] },
  );

/** Marks one claim verified without its TXT record (node admins only). */
export const useSkipVerification = (unit: string) =>
  useAction(
    (domainId: string) =>
      send(
        api.POST("/v1/units/{unitId}/domains/{domainId}/verify", {
          params: { path: { unitId: unit, domainId } },
        }),
      ),
    { inline: true, success: "Domain verified", invalidates: () => [keys.domains(unit)] },
  );

export const domainSettingsQuery = readQuery(keys.domainSettings, (signal) =>
  api.GET("/v1/node/gateway/domains", { signal }),
);

export const useUpdateDomainSettings = () =>
  useAction(
    (body: Based<Schemas["DomainSettingsUpdate"]>) =>
      read(api.PUT("/v1/node/gateway/domains", { body })),
    {
      inline: true,
      success: "Domain settings saved",
      // Shown at once: until a read lands, the form would go back to the resolvers it had.
      landed: (saved, _, client) => client.setQueryData(keys.domainSettings, saved),
      invalidates: () => [keys.domainSettings],
    },
  );

export const orgDomainVerificationQuery = (org: string) =>
  readQuery(keys.orgDomainVerification(org), (signal) =>
    api.GET("/v1/orgs/{orgId}/domain-verification", {
      params: { path: { orgId: org } },
      signal,
    }),
  );

export const useSetOrgDomainVerification = (org: string) =>
  useAction(
    (body: Based<Schemas["OrgDomainVerificationUpdate"]>) =>
      read(
        api.PUT("/v1/orgs/{orgId}/domain-verification", {
          params: { path: { orgId: org } },
          body,
        }),
      ),
    {
      inline: true,
      success: "Approved domains saved",
      invalidates: () => [keys.orgDomainVerification(org), roots.domains],
    },
  );

export const useRevokeProvenZone = (org: string) =>
  useAction(
    (zone: string) =>
      send(
        api.DELETE("/v1/orgs/{orgId}/domain-verification/zones/{zone}", {
          params: { path: { orgId: org, zone } },
        }),
      ),
    {
      inline: true,
      success: "Zone revoked",
      invalidates: () => [keys.orgDomainVerification(org), roots.domains],
    },
  );

/** What the requests a server answered are narrowed to; `""` leaves a filter off. */
export interface RequestFilter {
  readonly host: string;
  /** One status (`404`) or a class (`5xx`). */
  readonly status: string;
  readonly method: string;
  readonly path: string;
}

export const NO_REQUEST_FILTER: RequestFilter = { host: "", status: "", method: "", path: "" };

const REQUEST_PAGE = "100";

export const accessLogQuery = (unit: string, filter: RequestFilter) =>
  infiniteQueryOptions({
    queryKey: keys.accessLog(unit, { ...filter }),
    initialPageParam: "",
    queryFn: ({ signal, pageParam }) =>
      read(
        api.GET("/v1/units/{unitId}/access-log", {
          params: {
            path: { unitId: unit },
            query: {
              limit: REQUEST_PAGE,
              ...(filter.host === "" ? {} : { host: filter.host }),
              ...(filter.status === "" ? {} : { status: filter.status }),
              ...(filter.method === "" ? {} : { method: filter.method }),
              ...(filter.path === "" ? {} : { path: filter.path }),
              ...(pageParam === "" ? {} : { cursor: pageParam }),
            },
          },
          signal,
        }),
      ),
    getNextPageParam: (last) => last.next ?? undefined,
    placeholderData: keepPreviousData,
    // Each page scans the gateway's log: coming back reads the newest alone, not all it had loaded.
    gcTime: 0,
    refetchOnReconnect: false,
  });

/** Reads the newest page again and drops the older ones, which a refresh would reread one by one. */
export const refreshAccessLog = (client: QueryClient, unit: string, filter: RequestFilter) => {
  const { queryKey } = accessLogQuery(unit, filter);
  client.setQueryData(queryKey, (data) =>
    data === undefined
      ? data
      : { pages: data.pages.slice(0, 1), pageParams: data.pageParams.slice(0, 1) },
  );
  return client.refetchQueries({ queryKey, exact: true });
};
