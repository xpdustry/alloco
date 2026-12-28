import { Access, Api } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { Authorizer } from "#access/Authorizer.ts";
import { Credentials } from "#access/Credentials.ts";
import { Memberships } from "#access/Memberships.ts";
import { Organisations } from "#access/Organisations.ts";
import * as Roles from "#access/Roles.ts";
import * as Shares from "#access/Shares.ts";
import * as Tokens from "#access/Tokens.ts";
import { Domains } from "#domains/Domains.ts";
import * as TokenExpiry from "#ops/TokenExpiry.ts";
import { CommitCoordinator } from "#store/Commit.ts";

import * as HandlerContext from "./HandlerContext.ts";
import { publicLink } from "./HttpSecurity.ts";

export const layer = HttpApiBuilder.group(
  Api,
  "access",
  Effect.fn("Access.handlers")(function* (handlers) {
    const authorizer = yield* Authorizer;
    const credentials = yield* Credentials;
    const organisations = yield* Organisations;
    const memberships = yield* Memberships;
    const domains = yield* Domains;
    const commits = yield* CommitCoordinator;
    const { call, snapshot, spread } = yield* HandlerContext.make;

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
      .handle("listRoles", ({ params }) => snapshot("roles", Roles.list, params.orgId))
      .handle("createRole", ({ params, payload }) => call(Roles.create, params.orgId, payload))
      .handle("duplicateRole", ({ params, payload }) =>
        call(Roles.duplicate, params.orgId, params.roleId, payload.name),
      )
      .handle("updateRole", ({ params, payload }) =>
        call(Roles.update, params.orgId, params.roleId, payload),
      )
      .handle("deleteRole", ({ params }) => call(Roles.delete, params.orgId, params.roleId))
      .handle("listNodeRoles", () => snapshot("roles", Roles.list, Access.NODE_SCOPE))
      .handle("createNodeRole", ({ payload }) => call(Roles.create, Access.NODE_SCOPE, payload))
      .handle("duplicateNodeRole", ({ params, payload }) =>
        call(Roles.duplicate, Access.NODE_SCOPE, params.roleId, payload.name),
      )
      .handle("updateNodeRole", ({ params, payload }) =>
        call(Roles.update, Access.NODE_SCOPE, params.roleId, payload),
      )
      .handle("deleteNodeRole", ({ params }) =>
        call(Roles.delete, Access.NODE_SCOPE, params.roleId),
      )
      .handle("listMemberships", ({ query }) => spread(memberships.list, query.scope))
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
      .handle("listTokens", () => snapshot("tokens", Tokens.list))
      .handle("mintToken", ({ payload }) =>
        call(Tokens.mint, payload).pipe(Effect.provideService(Credentials, credentials)),
      )
      .handle("updateToken", ({ params, payload }) =>
        call(Tokens.update, params.tokenId, payload).pipe(
          // Its expiry warnings follow a new expiry at once, in a commit of their own: the change
          // stands whatever happens to them, and the next pass settles them anyway.
          Effect.tap(() =>
            payload.expiresAt === undefined
              ? Effect.void
              : TokenExpiry.settleToken(params.tokenId).pipe(
                  Effect.provideService(CommitCoordinator, commits),
                  Effect.catchCause((cause) =>
                    Effect.logWarning("token expiry settle failed", cause),
                  ),
                ),
          ),
        ),
      )
      .handle("revokeToken", ({ params }) => call(Tokens.revoke, params.tokenId))
      .handle("listShares", ({ params }) => spread(Shares.list, params.orgId))
      .handle("createShare", ({ payload }) => call(Shares.create, payload))
      .handle("revokeShare", ({ params }) => call(Shares.revoke, params.shareId))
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
