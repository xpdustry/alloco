/** Endpoint group for DNS integrations, unit domains, and the node gateway. */
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import * as Gateway from "../Gateway.ts";
import * as Ids from "../Ids.ts";
import { Authentication } from "./Authentication.ts";
import {
  Approved,
  OrgParams,
  Refusals,
  UnitParams,
  changed,
  created,
  removed,
} from "./Endpoints.ts";

export class GatewayGroup extends HttpApiGroup.make("gateway")
  .add(
    HttpApiEndpoint.get("listIntegrations", "/orgs/:orgId/integrations", {
      params: OrgParams,
      success: Gateway.IntegrationList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("createIntegration", "/orgs/:orgId/integrations", {
      params: OrgParams,
      headers: Approved,
      payload: Gateway.IntegrationCreate,
      success: created(Gateway.Integration),
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updateIntegration", "/orgs/:orgId/integrations/:integrationId", {
      params: { ...OrgParams, integrationId: Ids.IntegrationId },
      headers: Approved,
      payload: Gateway.IntegrationUpdate,
      success: changed(Gateway.Integration),
      error: Refusals,
    }),
    HttpApiEndpoint.delete("deleteIntegration", "/orgs/:orgId/integrations/:integrationId", {
      params: { ...OrgParams, integrationId: Ids.IntegrationId },
      headers: Approved,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listDomains", "/units/:unitId/domains", {
      params: UnitParams,
      success: Gateway.DomainList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("claimDomain", "/units/:unitId/domains", {
      params: UnitParams,
      headers: Approved,
      payload: Gateway.DomainClaim,
      success: created(Gateway.Domain),
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updateDomain", "/units/:unitId/domains/:domainId", {
      params: { ...UnitParams, domainId: Ids.DomainClaimId },
      headers: Approved,
      payload: Gateway.DomainUpdate,
      success: changed(Gateway.Domain),
      error: Refusals,
    }),
    HttpApiEndpoint.delete("releaseDomain", "/units/:unitId/domains/:domainId", {
      params: { ...UnitParams, domainId: Ids.DomainClaimId },
      headers: Approved,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.post("retryDomain", "/units/:unitId/domains/:domainId/retry", {
      params: { ...UnitParams, domainId: Ids.DomainClaimId },
      headers: Approved,
      success: changed(Gateway.Domain),
      error: Refusals,
    }),
    HttpApiEndpoint.get("getGateway", "/node/gateway", {
      success: Gateway.GatewayStatus,
      error: Refusals,
    }),
    HttpApiEndpoint.put("setPanelHostname", "/node/gateway/panel-hostname", {
      headers: Approved,
      payload: Gateway.PanelHostname,
      success: changed(Gateway.GatewayStatus),
      error: Refusals,
    }),
    HttpApiEndpoint.post("reconcileGateway", "/node/gateway/reconcile", {
      success: Gateway.GatewayStatus,
      error: Refusals,
    }),
  )
  .middleware(Authentication) {}
