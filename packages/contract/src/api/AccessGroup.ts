import { HttpApiGroup } from "effect/http-api";

import * as Access from "../Access.ts";
import * as Ids from "../Ids.ts";
import { Authentication } from "./Authentication.ts";
import { OrgParams, created, removed, del, get, idList, patch, post, put } from "./Endpoints.ts";
import * as Shared from "./SharedEndpoints.ts";

export class AccessGroup extends HttpApiGroup.make("access")
  .add(
    Shared.listOrganisations,
    post("createOrganisation", "/orgs", {
      payload: Access.OrganisationCreate,
      success: created(Access.Organisation),
    }),
    get("getOrganisation", "/orgs/:orgId", {
      params: OrgParams,
      success: Access.OrganisationSnapshot,
    }),
    patch("updateOrganisation", "/orgs/:orgId", {
      params: OrgParams,
      payload: Access.OrganisationUpdate,
      success: Access.Organisation,
    }),
    del("deleteOrganisation", "/orgs/:orgId", { params: OrgParams, success: removed }),
    put("setBudget", "/orgs/:orgId/budget", {
      params: OrgParams,
      payload: Access.BudgetUpdate,
      success: Access.Organisation,
    }),
    put("setRecipePolicy", "/orgs/:orgId/recipe-policy", {
      params: OrgParams,
      payload: Access.RecipePolicyUpdate,
      success: Access.Organisation,
    }),
    post("addPortRange", "/orgs/:orgId/port-ranges", {
      params: OrgParams,
      payload: Access.PortRangeCreate,
      success: created(Access.PortRange),
    }),
    put("setPortRanges", "/orgs/:orgId/port-ranges", {
      params: OrgParams,
      payload: Access.PortRangesSet,
      success: Access.Organisation,
    }),
    del("releasePortRange", "/orgs/:orgId/port-ranges/:rangeId", {
      params: { ...OrgParams, rangeId: Ids.PortRangeId },
      success: removed,
    }),
    get("listRoles", "/orgs/:orgId/roles", { params: OrgParams, success: Access.RoleList }),
    post("createRole", "/orgs/:orgId/roles", {
      params: OrgParams,
      payload: Access.RoleInput,
      success: created(Access.Role),
    }),
    post("duplicateRole", "/orgs/:orgId/roles/:roleId/duplicate", {
      params: { ...OrgParams, roleId: Ids.RoleId },
      payload: Access.RoleDuplicate,
      success: created(Access.Role),
    }),
    patch("updateRole", "/orgs/:orgId/roles/:roleId", {
      params: { ...OrgParams, roleId: Ids.RoleId },
      payload: Access.RoleUpdate,
      success: Access.Role,
    }),
    del("deleteRole", "/orgs/:orgId/roles/:roleId", {
      params: { ...OrgParams, roleId: Ids.RoleId },
      success: removed,
    }),
    get("getRoles", "/roles", {
      query: { homes: idList(Access.RoleHome) },
      success: Access.HomeRoleList,
    }),
    get("listNodeRoles", "/node/roles", { success: Access.RoleList }),
    post("createNodeRole", "/node/roles", {
      payload: Access.RoleInput,
      success: created(Access.Role),
    }),
    post("duplicateNodeRole", "/node/roles/:roleId/duplicate", {
      params: { roleId: Ids.RoleId },
      payload: Access.RoleDuplicate,
      success: created(Access.Role),
    }),
    patch("updateNodeRole", "/node/roles/:roleId", {
      params: { roleId: Ids.RoleId },
      payload: Access.RoleUpdate,
      success: Access.Role,
    }),
    del("deleteNodeRole", "/node/roles/:roleId", {
      params: { roleId: Ids.RoleId },
      success: removed,
    }),
    get("listMemberships", "/memberships", {
      query: { scope: Access.Scope },
      success: Access.MembershipList,
    }),
    post("grantMembership", "/memberships", {
      payload: Access.MembershipGrant,
      success: created(Access.Membership),
    }),
    patch("updateMembership", "/memberships/:membershipId", {
      params: { membershipId: Ids.MembershipId },
      payload: Access.MembershipUpdate,
      success: Access.Membership,
    }),
    del("removeMembership", "/memberships/:membershipId", {
      params: { membershipId: Ids.MembershipId },
      success: removed,
    }),
    get("listInvites", "/orgs/:orgId/invites", { params: OrgParams, success: Access.InviteList }),
    get("listNodeInvites", "/node/invites", { success: Access.InviteList }),
    post("createInvite", "/invites", {
      payload: Access.InviteCreate,
      success: created(Access.InviteCreated),
    }),
    del("withdrawInvite", "/invites/:inviteId", {
      params: { inviteId: Ids.InviteId },
      success: removed,
    }),
    del("removeInvite", "/orgs/:orgId/invites/:inviteId", {
      params: { ...OrgParams, inviteId: Ids.InviteId },
      success: removed,
    }),
    del("removeNodeInvite", "/node/invites/:inviteId", {
      params: { inviteId: Ids.InviteId },
      success: removed,
    }),
    del("clearInvites", "/orgs/:orgId/invites", {
      params: OrgParams,
      success: Access.InvitesCleared,
    }),
    del("clearNodeInvites", "/node/invites", { success: Access.InvitesCleared }),
    get("listTokens", "/me/tokens", { success: Access.TokenList }),
    post("mintToken", "/me/tokens", {
      payload: Access.TokenMint,
      success: created(Access.AgentTokenCreated),
    }),
    patch("updateToken", "/me/tokens/:tokenId", {
      params: { tokenId: Ids.TokenId },
      payload: Access.TokenUpdate,
      success: Access.AgentToken,
    }),
    del("revokeToken", "/me/tokens/:tokenId", {
      params: { tokenId: Ids.TokenId },
      success: removed,
    }),
    get("listShares", "/orgs/:orgId/shares", { params: OrgParams, success: Access.SharesOverview }),
    post("createShare", "/shares", { payload: Access.ShareCreate, success: created(Access.Share) }),
    del("revokeShare", "/shares/:shareId", { params: { shareId: Ids.ShareId }, success: removed }),
    post("check", "/checks", { payload: Access.CheckRequest, success: Access.CheckResult }),
  )
  .middleware(Authentication) {}
