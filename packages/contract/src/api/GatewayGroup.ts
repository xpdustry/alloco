import { HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Gateway from "../Gateway.ts";
import * as Ids from "../Ids.ts";
import { Authentication } from "./Authentication.ts";
import {
  OrgParams,
  ProjectParams,
  UnitParams,
  Query,
  created,
  removed,
  del,
  get,
  idList,
  patch,
  post,
  put,
} from "./Endpoints.ts";

export class GatewayGroup extends HttpApiGroup.make("gateway")
  .add(
    get("listIntegrations", "/orgs/:orgId/integrations", {
      params: OrgParams,
      success: Gateway.IntegrationList,
    }),
    get("getIntegrations", "/integrations", {
      query: { orgIds: idList(Ids.OrgId) },
      success: Gateway.OrganisationIntegrationList,
    }),
    post("createIntegration", "/orgs/:orgId/integrations", {
      params: OrgParams,
      payload: Gateway.IntegrationCreate,
      success: created(Gateway.Integration),
    }),
    patch("updateIntegration", "/orgs/:orgId/integrations/:integrationId", {
      params: { ...OrgParams, integrationId: Ids.IntegrationId },
      payload: Gateway.IntegrationUpdate,
      success: Gateway.Integration,
    }),
    post("testIntegration", "/orgs/:orgId/integrations/:integrationId/test", {
      params: { ...OrgParams, integrationId: Ids.IntegrationId },
      success: Gateway.Integration,
    }),
    del("deleteIntegration", "/orgs/:orgId/integrations/:integrationId", {
      params: { ...OrgParams, integrationId: Ids.IntegrationId },
      success: removed,
    }),
    get("listDomains", "/units/:unitId/domains", {
      params: UnitParams,
      success: Gateway.DomainList,
    }),
    get("listProjectDomains", "/projects/:projectId/domains", {
      params: ProjectParams,
      success: Gateway.ProjectDomainList,
    }),
    get("readAccessLog", "/units/:unitId/access-log", {
      params: UnitParams,
      query: {
        since: Schema.optional(Schema.DateTimeUtcFromString),
        until: Schema.optional(Schema.DateTimeUtcFromString),
        status: Schema.optional(Gateway.AccessLogStatus),
        host: Schema.optional(Gateway.AccessLogHost),
        method: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Za-z]{1,16}$/u))),
        path: Schema.optional(
          Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
        ).annotate({
          description: "Case-insensitive substring on path and query.",
        }),
        limit: Schema.optional(Query.accessLogLimit).annotate({
          description: "Max requests per page (default 100).",
        }),
        cursor: Schema.optional(Gateway.AccessLogCursor),
      },
      success: Gateway.AccessLogPage,
    }),
    post("claimDomain", "/units/:unitId/domains", {
      params: UnitParams,
      payload: Gateway.DomainClaim,
      success: created(Gateway.Domain),
    }),
    patch("updateDomain", "/units/:unitId/domains/:domainId", {
      params: { ...UnitParams, domainId: Ids.DomainClaimId },
      payload: Gateway.DomainUpdate,
      success: Gateway.Domain,
    }),
    del("releaseDomain", "/units/:unitId/domains/:domainId", {
      params: { ...UnitParams, domainId: Ids.DomainClaimId },
      success: removed,
    }),
    post("retryDomain", "/units/:unitId/domains/:domainId/retry", {
      params: { ...UnitParams, domainId: Ids.DomainClaimId },
      success: Gateway.Domain,
    }),
    post("verifyDomain", "/units/:unitId/domains/:domainId/verify", {
      params: { ...UnitParams, domainId: Ids.DomainClaimId },
      success: Gateway.Domain,
    }),
    get("getOrgDomainVerification", "/orgs/:orgId/domain-verification", {
      params: OrgParams,
      success: Gateway.OrgDomainVerification,
    }),
    put("setOrgDomainVerification", "/orgs/:orgId/domain-verification", {
      params: OrgParams,
      payload: Gateway.OrgDomainVerificationUpdate,
      success: Gateway.OrgDomainVerification,
    }),
    del("revokeProvenZone", "/orgs/:orgId/domain-verification/zones/:zone", {
      params: { ...OrgParams, zone: Gateway.ZoneName },
      success: removed,
    }),
    get("getDomainSettings", "/node/gateway/domains", { success: Gateway.DomainSettings }),
    put("updateDomainSettings", "/node/gateway/domains", {
      payload: Gateway.DomainSettingsUpdate,
      success: Gateway.DomainSettings,
    }),
    get("getGateway", "/node/gateway", { success: Gateway.GatewayStatus }),
    put("setPanelHostname", "/node/gateway/panel-hostname", {
      payload: Gateway.PanelHostname,
      success: Gateway.GatewayStatus,
    }),
    post("reconcileGateway", "/node/gateway/reconcile", { success: Gateway.GatewayStatus }),
  )
  .middleware(Authentication) {}
