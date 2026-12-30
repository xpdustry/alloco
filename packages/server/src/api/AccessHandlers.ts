import { Access, Api } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { Authorizer } from "#access/Authorizer.ts";
import { Memberships } from "#access/Memberships.ts";
import { Organisations } from "#access/Organisations.ts";
import { Roles } from "#access/Roles.ts";
import * as Shares from "#access/Shares.ts";
import { Tokens } from "#access/Tokens.ts";
import { Domains } from "#domains/Domains.ts";

import { as, asCaller, by, flat } from "./HandlerContext.ts";
import { publicLink } from "./HttpSecurity.ts";

const NODE = Access.NODE_SCOPE;

export const layer = HttpApiBuilder.group(
  Api,
  "access",
  Effect.fn("Access.handlers")(function* (handlers) {
    const authorizer = yield* Authorizer;
    const organisations = yield* Organisations;
    const roles = yield* Roles;
    const memberships = yield* Memberships;
    const tokens = yield* Tokens;
    const domains = yield* Domains;

    return handlers.handleAll({
      listOrganisations: by((who) => organisations.list(who).pipe(as("organisations"))),
      createOrganisation: by((who, { payload }) => organisations.create(who, payload)),
      getOrganisation: by((who, { params }) =>
        organisations.get(who, params.orgId).pipe(as("organisation")),
      ),
      updateOrganisation: by((who, { params, payload }) =>
        organisations.update(who, params.orgId, payload),
      ),
      deleteOrganisation: by((who, { params }) => organisations.delete(who, params.orgId)),
      setBudget: by((who, { params, payload }) =>
        organisations.setBudget(who, params.orgId, payload),
      ),
      setRecipePolicy: by((who, { params, payload }) =>
        organisations.setRecipePolicy(who, params.orgId, payload),
      ),
      addPortRange: by((who, { params, payload }) =>
        organisations.addPortRange(who, params.orgId, payload),
      ),
      setPortRanges: by((who, { params, payload }) =>
        organisations.setPortRanges(who, params.orgId, payload),
      ),
      releasePortRange: by((who, { params }) =>
        organisations.releasePortRange(who, params.orgId, params.rangeId),
      ),
      listRoles: by((who, { params }) => roles.list(who, params.orgId).pipe(as("roles"))),
      getRoles: by((who, { query }) => roles.listOf(who, query.homes).pipe(as("homes"))),
      createRole: by((who, { params, payload }) => roles.create(who, params.orgId, payload)),
      duplicateRole: by((who, { params, payload }) =>
        roles.duplicate(who, params.orgId, params.roleId, payload.name),
      ),
      updateRole: by((who, { params, payload }) =>
        roles.update(who, params.orgId, params.roleId, payload),
      ),
      deleteRole: by((who, { params }) => roles.delete(who, params.orgId, params.roleId)),
      listNodeRoles: by((who) => roles.list(who, NODE).pipe(as("roles"))),
      createNodeRole: by((who, { payload }) => roles.create(who, NODE, payload)),
      duplicateNodeRole: by((who, { params, payload }) =>
        roles.duplicate(who, NODE, params.roleId, payload.name),
      ),
      updateNodeRole: by((who, { params, payload }) =>
        roles.update(who, NODE, params.roleId, payload),
      ),
      deleteNodeRole: by((who, { params }) => roles.delete(who, NODE, params.roleId)),
      listMemberships: by((who, { query }) => flat(memberships.list(who, query.scope))),
      grantMembership: by((who, { payload: { personId: person, scope, roleId: role } }) =>
        memberships.grant(who, { person, scope, role }),
      ),
      updateMembership: by((who, { params, payload: { scope, roleId: role } }) =>
        memberships.update(who, params.membershipId, { scope, role }),
      ),
      removeMembership: by((who, { params }) => memberships.remove(who, params.membershipId)),
      listInvites: by((who, { params }) =>
        memberships.invites(who, params.orgId).pipe(as("invites")),
      ),
      listNodeInvites: by((who) => memberships.invites(who, NODE).pipe(as("invites"))),
      createInvite: by((who, { payload: { roleId: role, ...invite } }) =>
        memberships.createInvite(who, { ...invite, role }),
      ),
      withdrawInvite: by((who, { params }) => memberships.withdrawInvite(who, params.inviteId)),
      removeInvite: by((who, { params }) =>
        memberships.removeInvite(who, params.orgId, params.inviteId),
      ),
      removeNodeInvite: by((who, { params }) =>
        memberships.removeInvite(who, NODE, params.inviteId),
      ),
      clearInvites: by((who, { params }) => memberships.clearInvites(who, params.orgId)),
      clearNodeInvites: by((who) => memberships.clearInvites(who, NODE)),
      listTokens: by((who) => tokens.list(who).pipe(as("tokens"))),
      mintToken: by((who, { payload }) => tokens.mint(who, payload)),
      updateToken: by((who, { params, payload }) => tokens.update(who, params.tokenId, payload)),
      revokeToken: by((who, { params }) => tokens.revoke(who, params.tokenId)),
      listShares: by((who, { params }) => flat(Shares.list(who, params.orgId))),
      createShare: by((who, { payload }) => Shares.create(who, payload)),
      revokeShare: by((who, { params }) => Shares.revoke(who, params.shareId)),
      check: asCaller((who, { payload }) =>
        Effect.zipWith(
          authorizer.evaluate(who, payload.checks),
          domains.panelHostname,
          (result, panel) => ({
            ...result,
            decisions: result.decisions.map((decision) => ({
              ...decision,
              extendUrl: decision.extendUrl && publicLink(panel, decision.extendUrl),
            })),
          }),
        ),
      ),
    });
  }),
);
