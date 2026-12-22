/** Endpoint group for DNS integrations, unit domains, and the node gateway. */
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Gateway from "../Gateway.ts";
import * as Ids from "../Ids.ts";
import { Authentication } from "./Authentication.ts";
import { OrgParams, Query, Refusals, UnitParams, created, removed } from "./Endpoints.ts";

export class GatewayGroup extends HttpApiGroup.make("gateway")
  .add(
    HttpApiEndpoint.get("listIntegrations", "/orgs/:orgId/integrations", {
      params: OrgParams,
      success: Gateway.IntegrationList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("createIntegration", "/orgs/:orgId/integrations", {
      params: OrgParams,
      payload: Gateway.IntegrationCreate,
      success: created(Gateway.Integration),
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updateIntegration", "/orgs/:orgId/integrations/:integrationId", {
      params: { ...OrgParams, integrationId: Ids.IntegrationId },
      payload: Gateway.IntegrationUpdate,
      success: Gateway.Integration,
      error: Refusals,
    }),
    HttpApiEndpoint.post("testIntegration", "/orgs/:orgId/integrations/:integrationId/test", {
      params: { ...OrgParams, integrationId: Ids.IntegrationId },
      success: Gateway.Integration,
      error: Refusals,
    }),
    HttpApiEndpoint.delete("deleteIntegration", "/orgs/:orgId/integrations/:integrationId", {
      params: { ...OrgParams, integrationId: Ids.IntegrationId },
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listDomains", "/units/:unitId/domains", {
      params: UnitParams,
      success: Gateway.DomainList,
      error: Refusals,
    }),
    HttpApiEndpoint.get("readAccessLog", "/units/:unitId/access-log", {
      params: UnitParams,
      query: {
        since: Schema.optional(Schema.DateTimeUtcFromString).annotate({
          description: "Only requests answered at or after this time.",
        }),
        until: Schema.optional(Schema.DateTimeUtcFromString).annotate({
          description: "Only requests answered at or before this time.",
        }),
        status: Schema.optional(Gateway.AccessLogStatus),
        host: Schema.optional(Gateway.AccessLogHost),
        method: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Za-z]{1,16}$/u))),
        path: Schema.optional(
          Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
        ).annotate({ description: "Only requests whose path or query holds this, ignoring case." }),
        limit: Schema.optional(Query.accessLogLimit).annotate({
          description: "Requests a page holds: 100 unless asked.",
        }),
        cursor: Schema.optional(Gateway.AccessLogCursor),
      },
      success: Gateway.AccessLogPage,
      error: Refusals,
    }),
    HttpApiEndpoint.post("claimDomain", "/units/:unitId/domains", {
      params: UnitParams,
      payload: Gateway.DomainClaim,
      success: created(Gateway.Domain),
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updateDomain", "/units/:unitId/domains/:domainId", {
      params: { ...UnitParams, domainId: Ids.DomainClaimId },
      payload: Gateway.DomainUpdate,
      success: Gateway.Domain,
      error: Refusals,
    }),
    HttpApiEndpoint.delete("releaseDomain", "/units/:unitId/domains/:domainId", {
      params: { ...UnitParams, domainId: Ids.DomainClaimId },
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.post("retryDomain", "/units/:unitId/domains/:domainId/retry", {
      params: { ...UnitParams, domainId: Ids.DomainClaimId },
      success: Gateway.Domain,
      error: Refusals,
    }),
    HttpApiEndpoint.post("verifyDomain", "/units/:unitId/domains/:domainId/verify", {
      params: { ...UnitParams, domainId: Ids.DomainClaimId },
      success: Gateway.Domain,
      error: Refusals,
    }),
    HttpApiEndpoint.get("getOrgDomainVerification", "/orgs/:orgId/domain-verification", {
      params: OrgParams,
      success: Gateway.OrgDomainVerification,
      error: Refusals,
    }),
    HttpApiEndpoint.put("setOrgDomainVerification", "/orgs/:orgId/domain-verification", {
      params: OrgParams,
      payload: Gateway.OrgDomainVerificationUpdate,
      success: Gateway.OrgDomainVerification,
      error: Refusals,
    }),
    HttpApiEndpoint.delete("revokeProvenZone", "/orgs/:orgId/domain-verification/zones/:zone", {
      params: {
        ...OrgParams,
        zone: Gateway.ZoneName,
      },
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("getDomainSettings", "/node/gateway/domains", {
      success: Gateway.DomainSettings,
      error: Refusals,
    }),
    HttpApiEndpoint.put("updateDomainSettings", "/node/gateway/domains", {
      payload: Gateway.DomainSettingsUpdate,
      success: Gateway.DomainSettings,
      error: Refusals,
    }),
    HttpApiEndpoint.get("getGateway", "/node/gateway", {
      success: Gateway.GatewayStatus,
      error: Refusals,
    }),
    HttpApiEndpoint.put("setPanelHostname", "/node/gateway/panel-hostname", {
      payload: Gateway.PanelHostname,
      success: Gateway.GatewayStatus,
      error: Refusals,
    }),
    HttpApiEndpoint.post("reconcileGateway", "/node/gateway/reconcile", {
      success: Gateway.GatewayStatus,
      error: Refusals,
    }),
  )
  .middleware(Authentication) {}
