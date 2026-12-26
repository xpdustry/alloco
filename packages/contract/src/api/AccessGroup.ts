import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import * as Access from "../Access.ts";
import * as Ids from "../Ids.ts";
import { Authentication } from "./Authentication.ts";
import { OrgParams, SharedRefusals, created, removed } from "./Endpoints.ts";
import * as Shared from "./SharedEndpoints.ts";

export class AccessGroup extends HttpApiGroup.make("access")
  .add(
    Shared.listOrganisations,
    HttpApiEndpoint.post("createOrganisation", "/orgs", {
      payload: Access.OrganisationCreate,
      success: created(Access.Organisation),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getOrganisation", "/orgs/:orgId", {
      params: OrgParams,
      success: Access.OrganisationSnapshot,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.patch("updateOrganisation", "/orgs/:orgId", {
      params: OrgParams,
      payload: Access.OrganisationUpdate,
      success: Access.Organisation,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("deleteOrganisation", "/orgs/:orgId", {
      params: OrgParams,
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.put("setBudget", "/orgs/:orgId/budget", {
      params: OrgParams,
      payload: Access.BudgetUpdate,
      success: Access.Organisation,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.put("setRecipePolicy", "/orgs/:orgId/recipe-policy", {
      params: OrgParams,
      payload: Access.RecipePolicyUpdate,
      success: Access.Organisation,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("addPortRange", "/orgs/:orgId/port-ranges", {
      params: OrgParams,
      payload: Access.PortRangeCreate,
      success: created(Access.PortRange),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.put("setPortRanges", "/orgs/:orgId/port-ranges", {
      params: OrgParams,
      payload: Access.PortRangesSet,
      success: Access.Organisation,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("releasePortRange", "/orgs/:orgId/port-ranges/:rangeId", {
      params: { ...OrgParams, rangeId: Ids.PortRangeId },
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("listRoles", "/orgs/:orgId/roles", {
      params: OrgParams,
      success: Access.RoleList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("createRole", "/orgs/:orgId/roles", {
      params: OrgParams,
      payload: Access.RoleInput,
      success: created(Access.Role),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("duplicateRole", "/orgs/:orgId/roles/:roleId/duplicate", {
      params: { ...OrgParams, roleId: Ids.RoleId },
      payload: Access.RoleDuplicate,
      success: created(Access.Role),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.patch("updateRole", "/orgs/:orgId/roles/:roleId", {
      params: { ...OrgParams, roleId: Ids.RoleId },
      payload: Access.RoleUpdate,
      success: Access.Role,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("deleteRole", "/orgs/:orgId/roles/:roleId", {
      params: { ...OrgParams, roleId: Ids.RoleId },
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("listNodeRoles", "/node/roles", {
      success: Access.RoleList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("createNodeRole", "/node/roles", {
      payload: Access.RoleInput,
      success: created(Access.Role),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("duplicateNodeRole", "/node/roles/:roleId/duplicate", {
      params: { roleId: Ids.RoleId },
      payload: Access.RoleDuplicate,
      success: created(Access.Role),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.patch("updateNodeRole", "/node/roles/:roleId", {
      params: { roleId: Ids.RoleId },
      payload: Access.RoleUpdate,
      success: Access.Role,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("deleteNodeRole", "/node/roles/:roleId", {
      params: { roleId: Ids.RoleId },
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("listMemberships", "/memberships", {
      query: { scope: Access.Scope },
      success: Access.MembershipList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("grantMembership", "/memberships", {
      payload: Access.MembershipGrant,
      success: created(Access.Membership),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.patch("updateMembership", "/memberships/:membershipId", {
      params: { membershipId: Ids.MembershipId },
      payload: Access.MembershipUpdate,
      success: Access.Membership,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("removeMembership", "/memberships/:membershipId", {
      params: { membershipId: Ids.MembershipId },
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("listInvites", "/orgs/:orgId/invites", {
      params: OrgParams,
      success: Access.InviteList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("listNodeInvites", "/node/invites", {
      success: Access.InviteList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("createInvite", "/invites", {
      payload: Access.InviteCreate,
      success: created(Access.InviteCreated),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("withdrawInvite", "/invites/:inviteId", {
      params: { inviteId: Ids.InviteId },
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("removeInvite", "/orgs/:orgId/invites/:inviteId", {
      params: { ...OrgParams, inviteId: Ids.InviteId },
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("removeNodeInvite", "/node/invites/:inviteId", {
      params: { inviteId: Ids.InviteId },
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("clearInvites", "/orgs/:orgId/invites", {
      params: OrgParams,
      success: Access.InvitesCleared,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("clearNodeInvites", "/node/invites", {
      success: Access.InvitesCleared,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("listTokens", "/me/tokens", {
      success: Access.TokenList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("mintToken", "/me/tokens", {
      payload: Access.TokenMint,
      success: created(Access.AgentTokenCreated),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.patch("updateToken", "/me/tokens/:tokenId", {
      params: { tokenId: Ids.TokenId },
      payload: Access.TokenUpdate,
      success: Access.AgentToken,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("revokeToken", "/me/tokens/:tokenId", {
      params: { tokenId: Ids.TokenId },
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("listShares", "/orgs/:orgId/shares", {
      params: OrgParams,
      success: Access.SharesOverview,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("createShare", "/shares", {
      payload: Access.ShareCreate,
      success: created(Access.Share),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("revokeShare", "/shares/:shareId", {
      params: { shareId: Ids.ShareId },
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("check", "/checks", {
      payload: Access.CheckRequest,
      success: Access.CheckResult,
      error: SharedRefusals,
    }),
  )
  .middleware(Authentication) {}
