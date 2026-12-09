/** Endpoint group for organisations, roles, memberships, invites, tokens, and shares. */
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import * as Access from "../Access.ts";
import * as Ids from "../Ids.ts";
import { Authentication } from "./Authentication.ts";
import { OrgParams, Refusals, created, removed } from "./Endpoints.ts";

export class AccessGroup extends HttpApiGroup.make("access")
  .add(
    HttpApiEndpoint.get("listOrganisations", "/orgs", {
      success: Access.OrganisationList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("createOrganisation", "/orgs", {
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
      payload: Access.OrganisationUpdate,
      success: Access.Organisation,
      error: Refusals,
    }),
    HttpApiEndpoint.delete("deleteOrganisation", "/orgs/:orgId", {
      params: OrgParams,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.put("setBudget", "/orgs/:orgId/budget", {
      params: OrgParams,
      payload: Access.BudgetUpdate,
      success: Access.Organisation,
      error: Refusals,
    }),
    HttpApiEndpoint.put("setRecipePolicy", "/orgs/:orgId/recipe-policy", {
      params: OrgParams,
      payload: Access.RecipePolicyUpdate,
      success: Access.Organisation,
      error: Refusals,
    }),
    HttpApiEndpoint.post("addPortRange", "/orgs/:orgId/port-ranges", {
      params: OrgParams,
      payload: Access.PortRangeCreate,
      success: created(Access.PortRange),
      error: Refusals,
    }),
    HttpApiEndpoint.put("setPortRanges", "/orgs/:orgId/port-ranges", {
      params: OrgParams,
      payload: Access.PortRangesSet,
      success: Access.Organisation,
      error: Refusals,
    }),
    HttpApiEndpoint.delete("releasePortRange", "/orgs/:orgId/port-ranges/:rangeId", {
      params: { ...OrgParams, rangeId: Ids.PortRangeId },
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
      payload: Access.RoleInput,
      success: created(Access.Role),
      error: Refusals,
    }),
    HttpApiEndpoint.post("duplicateRole", "/orgs/:orgId/roles/:roleId/duplicate", {
      params: { ...OrgParams, roleId: Ids.RoleId },
      payload: Access.RoleDuplicate,
      success: created(Access.Role),
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updateRole", "/orgs/:orgId/roles/:roleId", {
      params: { ...OrgParams, roleId: Ids.RoleId },
      payload: Access.RoleUpdate,
      success: Access.Role,
      error: Refusals,
    }),
    HttpApiEndpoint.delete("deleteRole", "/orgs/:orgId/roles/:roleId", {
      params: { ...OrgParams, roleId: Ids.RoleId },
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listNodeRoles", "/node/roles", {
      success: Access.RoleList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("createNodeRole", "/node/roles", {
      payload: Access.RoleInput,
      success: created(Access.Role),
      error: Refusals,
    }),
    HttpApiEndpoint.post("duplicateNodeRole", "/node/roles/:roleId/duplicate", {
      params: { roleId: Ids.RoleId },
      payload: Access.RoleDuplicate,
      success: created(Access.Role),
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updateNodeRole", "/node/roles/:roleId", {
      params: { roleId: Ids.RoleId },
      payload: Access.RoleUpdate,
      success: Access.Role,
      error: Refusals,
    }),
    HttpApiEndpoint.delete("deleteNodeRole", "/node/roles/:roleId", {
      params: { roleId: Ids.RoleId },
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listMemberships", "/memberships", {
      query: { scope: Access.Scope },
      success: Access.MembershipList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("grantMembership", "/memberships", {
      payload: Access.MembershipGrant,
      success: created(Access.Membership),
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updateMembership", "/memberships/:membershipId", {
      params: { membershipId: Ids.MembershipId },
      payload: Access.MembershipUpdate,
      success: Access.Membership,
      error: Refusals,
    }),
    HttpApiEndpoint.delete("removeMembership", "/memberships/:membershipId", {
      params: { membershipId: Ids.MembershipId },
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listInvites", "/orgs/:orgId/invites", {
      params: OrgParams,
      success: Access.InviteList,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listNodeInvites", "/node/invites", {
      success: Access.InviteList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("createInvite", "/invites", {
      payload: Access.InviteCreate,
      success: created(Access.InviteCreated),
      error: Refusals,
    }),
    HttpApiEndpoint.delete("withdrawInvite", "/invites/:inviteId", {
      params: { inviteId: Ids.InviteId },
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listTokens", "/me/tokens", {
      success: Access.TokenList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("mintToken", "/me/tokens", {
      payload: Access.TokenMint,
      success: created(Access.AgentTokenCreated),
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updateToken", "/me/tokens/:tokenId", {
      params: { tokenId: Ids.TokenId },
      payload: Access.TokenUpdate,
      success: Access.AgentToken,
      error: Refusals,
    }),
    HttpApiEndpoint.delete("revokeToken", "/me/tokens/:tokenId", {
      params: { tokenId: Ids.TokenId },
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listShares", "/orgs/:orgId/shares", {
      params: OrgParams,
      success: Access.SharesOverview,
      error: Refusals,
    }),
    HttpApiEndpoint.post("createShare", "/shares", {
      payload: Access.ShareCreate,
      success: created(Access.Share),
      error: Refusals,
    }),
    HttpApiEndpoint.delete("revokeShare", "/shares/:shareId", {
      params: { shareId: Ids.ShareId },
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
