import { queryOptions } from "@tanstack/react-query";

import { api, read, send, useAction, type Schemas } from "./client.ts";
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
  queryOptions({
    queryKey: keys.domains(unit),
    queryFn: ({ signal }) =>
      read(api.GET("/v1/units/{unitId}/domains", { params: { path: { unitId: unit } }, signal })),
  });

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

export const useUpdateDomain = (unit: string) =>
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
    { inline: true, success: "Domain saved", invalidates: () => [keys.domains(unit)] },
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

export const domainSettingsQuery = queryOptions({
  queryKey: keys.domainSettings,
  queryFn: ({ signal }) => read(api.GET("/v1/node/gateway/domains", { signal })),
});

export const useUpdateDomainSettings = () =>
  useAction(
    (body: Based<Schemas["DomainSettingsUpdate"]>) =>
      send(api.PUT("/v1/node/gateway/domains", { body })),
    { inline: true, success: "Domain settings saved", invalidates: () => [keys.domainSettings] },
  );

export const orgDomainVerificationQuery = (org: string) =>
  queryOptions({
    queryKey: keys.orgDomainVerification(org),
    queryFn: ({ signal }) =>
      read(
        api.GET("/v1/orgs/{orgId}/domain-verification", {
          params: { path: { orgId: org } },
          signal,
        }),
      ),
  });

export const useSetOrgDomainVerification = (org: string) =>
  useAction(
    (body: Based<Schemas["OrgDomainVerificationUpdate"]>) =>
      send(
        api.PUT("/v1/orgs/{orgId}/domain-verification", {
          params: { path: { orgId: org } },
          body,
        }),
      ),
    {
      inline: true,
      success: "Domain verification saved",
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
