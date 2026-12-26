import { Access, Api } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { Authorizer } from "#access/Authorizer.ts";
import { Memberships } from "#access/MembershipService.ts";
import { Organisations } from "#access/OrganisationService.ts";
import { Roles } from "#access/RoleService.ts";
import { Shares } from "#access/ShareService.ts";
import { Tokens } from "#access/TokenService.ts";
import { Domains } from "#domains/DomainService.ts";
import { TokenExpiry } from "#ops/TokenExpiry.ts";

import { call, snapshot } from "./HandlerContext.ts";
import { publicLink } from "./HttpSecurity.ts";

export const layer = HttpApiBuilder.group(
  Api,
  "access",
  Effect.fn("Access.handlers")(function* (handlers) {
    const authorizer = yield* Authorizer;
    const organisations = yield* Organisations;
    const roles = yield* Roles;
    const memberships = yield* Memberships;
    const tokens = yield* Tokens;
    const shares = yield* Shares;
    const domains = yield* Domains;
    const expiry = yield* TokenExpiry;

    return handlers
      .handle("listOrganisations", () => snapshot("organisations", organisations.list))
      .handle("createOrganisation", ({ payload }) => call(organisations.create, payload))
      .handle("getOrganisation", ({ params }) =>
        snapshot("organisation", organisations.get, params.orgId),
      )
      .handle("updateOrganisation", ({ params, payload }) =>
        call(organisations.update, params.orgId, payload),
      )
      .handle("deleteOrganisation", ({ params }) => call(organisations.delete, params.orgId))
      .handle("setBudget", ({ params, payload }) =>
        call(organisations.setBudget, params.orgId, payload),
      )
      .handle("setRecipePolicy", ({ params, payload }) =>
        call(organisations.setRecipePolicy, params.orgId, payload),
      )
      .handle("addPortRange", ({ params, payload }) =>
        call(organisations.addPortRange, params.orgId, payload),
      )
      .handle("setPortRanges", ({ params, payload }) =>
        call(organisations.setPortRanges, params.orgId, payload),
      )
      .handle("releasePortRange", ({ params }) =>
        call(organisations.releasePortRange, params.orgId, params.rangeId),
      )
      .handle("listRoles", ({ params }) => snapshot("roles", roles.list, params.orgId))
      .handle("createRole", ({ params, payload }) => call(roles.create, params.orgId, payload))
      .handle("duplicateRole", ({ params, payload }) =>
        call(roles.duplicate, params.orgId, params.roleId, payload.name),
      )
      .handle("updateRole", ({ params, payload }) =>
        call(roles.update, params.orgId, params.roleId, payload),
      )
      .handle("deleteRole", ({ params }) => call(roles.delete, params.orgId, params.roleId))
      .handle("listNodeRoles", () => snapshot("roles", roles.list, Access.NODE_SCOPE))
      .handle("createNodeRole", ({ payload }) => call(roles.create, Access.NODE_SCOPE, payload))
      .handle("duplicateNodeRole", ({ params, payload }) =>
        call(roles.duplicate, Access.NODE_SCOPE, params.roleId, payload.name),
      )
      .handle("updateNodeRole", ({ params, payload }) =>
        call(roles.update, Access.NODE_SCOPE, params.roleId, payload),
      )
      .handle("deleteNodeRole", ({ params }) =>
        call(roles.delete, Access.NODE_SCOPE, params.roleId),
      )
      .handle("listMemberships", ({ query }) =>
        Effect.map(call(memberships.list, query.scope), ({ cursor, value }) => ({
          cursor,
          ...value,
        })),
      )
      .handle("grantMembership", ({ payload }) =>
        call(memberships.grant, {
          person: payload.personId,
          scope: payload.scope,
          role: payload.roleId,
        }),
      )
      .handle("updateMembership", ({ params, payload }) =>
        call(memberships.update, params.membershipId, {
          scope: payload.scope,
          role: payload.roleId,
        }),
      )
      .handle("removeMembership", ({ params }) => call(memberships.remove, params.membershipId))
      .handle("listInvites", ({ params }) => snapshot("invites", memberships.invites, params.orgId))
      .handle("listNodeInvites", () => snapshot("invites", memberships.invites, Access.NODE_SCOPE))
      .handle("createInvite", ({ payload }) =>
        call(memberships.createInvite, {
          scope: payload.scope,
          additionalScopes: payload.additionalScopes,
          role: payload.roleId,
        }),
      )
      .handle("withdrawInvite", ({ params }) => call(memberships.withdrawInvite, params.inviteId))
      .handle("removeInvite", ({ params }) =>
        call(memberships.removeInvite, params.orgId, params.inviteId),
      )
      .handle("removeNodeInvite", ({ params }) =>
        call(memberships.removeInvite, Access.NODE_SCOPE, params.inviteId),
      )
      .handle("clearInvites", ({ params }) => call(memberships.clearInvites, params.orgId))
      .handle("clearNodeInvites", () => call(memberships.clearInvites, Access.NODE_SCOPE))
      .handle("listTokens", () => snapshot("tokens", tokens.list))
      .handle("mintToken", ({ payload }) => call(tokens.mint, payload))
      .handle("updateToken", ({ params, payload }) =>
        call(tokens.update, params.tokenId, payload).pipe(
          // Its expiry warnings follow a new expiry at once, in a commit of their own: the change
          // stands whatever happens to them, and the next pass settles them anyway.
          Effect.tap(() =>
            payload.expiresAt === undefined
              ? Effect.void
              : expiry
                  .settleToken(params.tokenId)
                  .pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning("token expiry settle failed", cause),
                    ),
                  ),
          ),
        ),
      )
      .handle("revokeToken", ({ params }) => call(tokens.revoke, params.tokenId))
      .handle("listShares", ({ params }) =>
        call(shares.list, params.orgId).pipe(
          Effect.map(({ cursor, value }) => ({ cursor, ...value })),
        ),
      )
      .handle("createShare", ({ payload }) => call(shares.create, payload))
      .handle("revokeShare", ({ params }) => call(shares.revoke, params.shareId))
      .handle("check", ({ payload }) =>
        Effect.zipWith(
          call(authorizer.evaluate, payload.checks),
          domains.panelHostname,
          (result, panel) => ({
            ...result,
            decisions: result.decisions.map((decision) =>
              decision.extendUrl === null
                ? decision
                : { ...decision, extendUrl: publicLink(panel, decision.extendUrl) },
            ),
          }),
        ),
      );
  }),
);
