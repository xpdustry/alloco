/** Endpoint group for organisations, roles, memberships, invites, tokens, approval requests, and shares. */
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import * as Access from "../Access.ts";
import * as Ids from "../Ids.ts";
import { Authentication } from "./Authentication.ts";
import { Approved, OrgParams, Refusals, changed, created, removed } from "./Endpoints.ts";

export class AccessGroup extends HttpApiGroup.make("access")
  .add(
    HttpApiEndpoint.get("listOrganisations", "/orgs", {
      success: Access.OrganisationList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("createOrganisation", "/orgs", {
      headers: Approved,
      payload: Access.OrganisationCreate,
      success: created(Access.Organisation),
      error: Refusals,
    }),
    HttpApiEndpoint.get("getOrganisation", "/orgs/:orgId", {
      params: OrgParams,
      success: Access.OrganisationSnapshot,
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updateOrganisation", "/orgs/:orgId", {
      params: OrgParams,
      headers: Approved,
      payload: Access.OrganisationUpdate,
      success: changed(Access.Organisation),
      error: Refusals,
    }),
    HttpApiEndpoint.delete("deleteOrganisation", "/orgs/:orgId", {
      params: OrgParams,
      headers: Approved,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.put("setBudget", "/orgs/:orgId/budget", {
      params: OrgParams,
      headers: Approved,
      payload: Access.BudgetUpdate,
      success: changed(Access.Organisation),
      error: Refusals,
    }),
    HttpApiEndpoint.put("setRecipePolicy", "/orgs/:orgId/recipe-policy", {
      params: OrgParams,
      headers: Approved,
      payload: Access.RecipePolicyUpdate,
      success: changed(Access.Organisation),
      error: Refusals,
    }),
    HttpApiEndpoint.post("addPortRange", "/orgs/:orgId/port-ranges", {
      params: OrgParams,
      headers: Approved,
      payload: Access.PortRangeCreate,
      success: created(Access.PortRange),
      error: Refusals,
    }),
    HttpApiEndpoint.put("setPortRanges", "/orgs/:orgId/port-ranges", {
      params: OrgParams,
      headers: Approved,
      payload: Access.PortRangesSet,
      success: changed(Access.Organisation),
      error: Refusals,
    }),
    HttpApiEndpoint.delete("releasePortRange", "/orgs/:orgId/port-ranges/:rangeId", {
      params: { ...OrgParams, rangeId: Ids.PortRangeId },
      headers: Approved,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listRoles", "/orgs/:orgId/roles", {
      params: OrgParams,
      success: Access.RoleList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("createRole", "/orgs/:orgId/roles", {
      params: OrgParams,
      headers: Approved,
      payload: Access.RoleInput,
      success: created(Access.Role),
      error: Refusals,
    }),
    HttpApiEndpoint.post("duplicateRole", "/orgs/:orgId/roles/:roleId/duplicate", {
      params: { ...OrgParams, roleId: Ids.RoleId },
      headers: Approved,
      payload: Access.RoleDuplicate,
      success: created(Access.Role),
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updateRole", "/orgs/:orgId/roles/:roleId", {
      params: { ...OrgParams, roleId: Ids.RoleId },
      headers: Approved,
      payload: Access.RoleUpdate,
      success: changed(Access.Role),
      error: Refusals,
    }),
    HttpApiEndpoint.delete("deleteRole", "/orgs/:orgId/roles/:roleId", {
      params: { ...OrgParams, roleId: Ids.RoleId },
      headers: Approved,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listMemberships", "/memberships", {
      query: { scope: Access.Scope },
      success: Access.MembershipList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("grantMembership", "/memberships", {
      headers: Approved,
      payload: Access.MembershipGrant,
      success: created(Access.Membership),
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updateMembership", "/memberships/:membershipId", {
      params: { membershipId: Ids.MembershipId },
      headers: Approved,
      payload: Access.MembershipUpdate,
      success: changed(Access.Membership),
      error: Refusals,
    }),
    HttpApiEndpoint.delete("removeMembership", "/memberships/:membershipId", {
      params: { membershipId: Ids.MembershipId },
      headers: Approved,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listInvites", "/orgs/:orgId/invites", {
      params: OrgParams,
      success: Access.InviteList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("createInvite", "/invites", {
      headers: Approved,
      payload: Access.InviteCreate,
      success: created(Access.InviteCreated),
      error: Refusals,
    }),
    HttpApiEndpoint.delete("withdrawInvite", "/invites/:inviteId", {
      params: { inviteId: Ids.InviteId },
      headers: Approved,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listTokens", "/me/tokens", {
      success: Access.TokenList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("mintToken", "/me/tokens", {
      headers: Approved,
      payload: Access.TokenMint,
      success: created(Access.AgentTokenCreated),
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updateToken", "/me/tokens/:tokenId", {
      params: { tokenId: Ids.TokenId },
      headers: Approved,
      payload: Access.TokenUpdate,
      success: changed(Access.AgentToken),
      error: Refusals,
    }),
    HttpApiEndpoint.delete("revokeToken", "/me/tokens/:tokenId", {
      params: { tokenId: Ids.TokenId },
      headers: Approved,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listRequests", "/me/requests", {
      success: Access.RequestList,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listAllowances", "/me/allowances", {
      success: Access.AllowanceList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("decideRequest", "/requests/:requestId/decisions", {
      params: { requestId: Ids.RequestId },
      headers: Approved,
      payload: Access.DecisionInput,
      success: Access.ApprovalRequest,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listShares", "/orgs/:orgId/shares", {
      params: OrgParams,
      success: Access.SharesOverview,
      error: Refusals,
    }),
    HttpApiEndpoint.post("createShare", "/shares", {
      headers: Approved,
      payload: Access.ShareCreate,
      success: created(Access.Share),
      error: Refusals,
    }),
    HttpApiEndpoint.delete("revokeShare", "/shares/:shareId", {
      params: { shareId: Ids.ShareId },
      headers: Approved,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.post("check", "/checks", {
      payload: Access.CheckRequest,
      success: Access.CheckResult,
      error: Refusals,
    }),
  )
  .middleware(Authentication) {}
