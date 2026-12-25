import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Gateway from "../Gateway.ts";
import * as Ids from "../Ids.ts";
import { Authentication } from "./Authentication.ts";
import { OrgParams, Query, SharedRefusals, UnitParams, created, removed } from "./Endpoints.ts";

export class GatewayGroup extends HttpApiGroup.make("gateway")
  .add(
    HttpApiEndpoint.get("listIntegrations", "/orgs/:orgId/integrations", {
      params: OrgParams,
      success: Gateway.IntegrationList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("createIntegration", "/orgs/:orgId/integrations", {
      params: OrgParams,
      payload: Gateway.IntegrationCreate,
      success: created(Gateway.Integration),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.patch("updateIntegration", "/orgs/:orgId/integrations/:integrationId", {
      params: { ...OrgParams, integrationId: Ids.IntegrationId },
      payload: Gateway.IntegrationUpdate,
      success: Gateway.Integration,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("testIntegration", "/orgs/:orgId/integrations/:integrationId/test", {
      params: { ...OrgParams, integrationId: Ids.IntegrationId },
      success: Gateway.Integration,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("deleteIntegration", "/orgs/:orgId/integrations/:integrationId", {
      params: { ...OrgParams, integrationId: Ids.IntegrationId },
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("listDomains", "/units/:unitId/domains", {
      params: UnitParams,
      success: Gateway.DomainList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("readAccessLog", "/units/:unitId/access-log", {
      params: UnitParams,
      query: {
        since: Schema.optional(Schema.DateTimeUtcFromString).annotate({
          description: "Include only requests handled at or after this timestamp.",
        }),
        until: Schema.optional(Schema.DateTimeUtcFromString).annotate({
          description: "Include only requests handled at or before this timestamp.",
        }),
        status: Schema.optional(Gateway.AccessLogStatus),
        host: Schema.optional(Gateway.AccessLogHost),
        method: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Za-z]{1,16}$/u))),
        path: Schema.optional(
          Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
        ).annotate({
          description: "Case-insensitive substring matched against the request path and query.",
        }),
        limit: Schema.optional(Query.accessLogLimit).annotate({
          description: "Maximum requests returned per page. Defaults to 100.",
        }),
        cursor: Schema.optional(Gateway.AccessLogCursor),
      },
      success: Gateway.AccessLogPage,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("claimDomain", "/units/:unitId/domains", {
      params: UnitParams,
      payload: Gateway.DomainClaim,
      success: created(Gateway.Domain),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.patch("updateDomain", "/units/:unitId/domains/:domainId", {
      params: { ...UnitParams, domainId: Ids.DomainClaimId },
      payload: Gateway.DomainUpdate,
      success: Gateway.Domain,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("releaseDomain", "/units/:unitId/domains/:domainId", {
      params: { ...UnitParams, domainId: Ids.DomainClaimId },
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("retryDomain", "/units/:unitId/domains/:domainId/retry", {
      params: { ...UnitParams, domainId: Ids.DomainClaimId },
      success: Gateway.Domain,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("verifyDomain", "/units/:unitId/domains/:domainId/verify", {
      params: { ...UnitParams, domainId: Ids.DomainClaimId },
      success: Gateway.Domain,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getOrgDomainVerification", "/orgs/:orgId/domain-verification", {
      params: OrgParams,
      success: Gateway.OrgDomainVerification,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.put("setOrgDomainVerification", "/orgs/:orgId/domain-verification", {
      params: OrgParams,
      payload: Gateway.OrgDomainVerificationUpdate,
      success: Gateway.OrgDomainVerification,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("revokeProvenZone", "/orgs/:orgId/domain-verification/zones/:zone", {
      params: {
        ...OrgParams,
        zone: Gateway.ZoneName,
      },
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getDomainSettings", "/node/gateway/domains", {
      success: Gateway.DomainSettings,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.put("updateDomainSettings", "/node/gateway/domains", {
      payload: Gateway.DomainSettingsUpdate,
      success: Gateway.DomainSettings,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getGateway", "/node/gateway", {
      success: Gateway.GatewayStatus,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.put("setPanelHostname", "/node/gateway/panel-hostname", {
      payload: Gateway.PanelHostname,
      success: Gateway.GatewayStatus,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("reconcileGateway", "/node/gateway/reconcile", {
      success: Gateway.GatewayStatus,
      error: SharedRefusals,
    }),
  )
  .middleware(Authentication) {}
