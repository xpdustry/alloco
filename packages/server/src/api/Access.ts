import { Access, Api, type Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { Authorizer } from "#access/Authorizer.ts";
import { Memberships } from "#access/Memberships.ts";
import { Organisations } from "#access/Organisations.ts";
import { type Home, Roles } from "#access/Roles.ts";
import { Shares } from "#access/Shares.ts";
import { Tokens } from "#access/Tokens.ts";
import { Domains } from "#catalog/Domains.ts";

import { asCaller } from "./Callers.ts";
import { problems } from "./ProblemMap.ts";
import { publicLink } from "./Security.ts";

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

    const listRoles = (home: Home) =>
      asCaller((principal) =>
        problems(roles.list(principal, home)).pipe(
          Effect.map(({ cursor, value }) => ({ cursor, roles: value })),
        ),
      );
    const createRole = (home: Home, input: typeof Access.RoleInput.Type) =>
      asCaller((principal) => problems(roles.create(principal, home, input)));
    const duplicateRole = (home: Home, role: Ids.RoleId, name: string) =>
      asCaller((principal) => problems(roles.duplicate(principal, home, role, name)));
    const updateRole = (home: Home, role: Ids.RoleId, input: typeof Access.RoleUpdate.Type) =>
      asCaller((principal) => problems(roles.update(principal, home, role, input)));
    const deleteRole = (home: Home, role: Ids.RoleId) =>
      asCaller((principal) => problems(roles.delete(principal, home, role)));

    const listInvites = (home: Home) =>
      asCaller((principal) =>
        problems(memberships.invites(principal, home)).pipe(
          Effect.map(({ cursor, value }) => ({ cursor, invites: value })),
        ),
      );

    return handlers
      .handle("listOrganisations", () =>
        asCaller((principal) =>
          problems(organisations.list(principal)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, organisations: value })),
          ),
        ),
      )
      .handle("createOrganisation", ({ payload }) =>
        asCaller((principal) => problems(organisations.create(principal, payload))),
      )
      .handle("getOrganisation", ({ params }) =>
        asCaller((principal) =>
          problems(organisations.get(principal, params.orgId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, organisation: value })),
          ),
        ),
      )
      .handle("updateOrganisation", ({ params, payload }) =>
        asCaller((principal) => problems(organisations.update(principal, params.orgId, payload))),
      )
      .handle("deleteOrganisation", ({ params }) =>
        asCaller((principal) => problems(organisations.delete(principal, params.orgId))),
      )
      .handle("setBudget", ({ params, payload }) =>
        asCaller((principal) =>
          problems(organisations.setBudget(principal, params.orgId, payload)),
        ),
      )
      .handle("setRecipePolicy", ({ params, payload }) =>
        asCaller((principal) =>
          problems(organisations.setRecipePolicy(principal, params.orgId, payload)),
        ),
      )
      .handle("addPortRange", ({ params, payload }) =>
        asCaller((principal) =>
          problems(organisations.addPortRange(principal, params.orgId, payload)),
        ),
      )
      .handle("setPortRanges", ({ params, payload }) =>
        asCaller((principal) =>
          problems(organisations.setPortRanges(principal, params.orgId, payload)),
        ),
      )
      .handle("releasePortRange", ({ params }) =>
        asCaller((principal) =>
          problems(organisations.releasePortRange(principal, params.orgId, params.rangeId)),
        ),
      )
      .handle("listRoles", ({ params }) => listRoles(params.orgId))
      .handle("createRole", ({ params, payload }) => createRole(params.orgId, payload))
      .handle("duplicateRole", ({ params, payload }) =>
        duplicateRole(params.orgId, params.roleId, payload.name),
      )
      .handle("updateRole", ({ params, payload }) =>
        updateRole(params.orgId, params.roleId, payload),
      )
      .handle("deleteRole", ({ params }) => deleteRole(params.orgId, params.roleId))
      .handle("listNodeRoles", () => listRoles(Access.NODE_SCOPE))
      .handle("createNodeRole", ({ payload }) => createRole(Access.NODE_SCOPE, payload))
      .handle("duplicateNodeRole", ({ params, payload }) =>
        duplicateRole(Access.NODE_SCOPE, params.roleId, payload.name),
      )
      .handle("updateNodeRole", ({ params, payload }) =>
        updateRole(Access.NODE_SCOPE, params.roleId, payload),
      )
      .handle("deleteNodeRole", ({ params }) => deleteRole(Access.NODE_SCOPE, params.roleId))
      .handle("listMemberships", ({ query }) =>
        asCaller((principal) =>
          problems(memberships.list(principal, query.scope)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, memberships: value })),
          ),
        ),
      )
      .handle("grantMembership", ({ payload }) =>
        asCaller((principal) =>
          problems(
            memberships.grant(principal, {
              person: payload.personId,
              scope: payload.scope,
              role: payload.roleId,
            }),
          ),
        ),
      )
      .handle("updateMembership", ({ params, payload }) =>
        asCaller((principal) =>
          problems(
            memberships.update(principal, params.membershipId, {
              scope: payload.scope,
              role: payload.roleId,
            }),
          ),
        ),
      )
      .handle("removeMembership", ({ params }) =>
        asCaller((principal) => problems(memberships.remove(principal, params.membershipId))),
      )
      .handle("listInvites", ({ params }) => listInvites(params.orgId))
      .handle("listNodeInvites", () => listInvites(Access.NODE_SCOPE))
      .handle("createInvite", ({ payload }) =>
        asCaller((principal) =>
          problems(
            memberships.createInvite(principal, {
              scope: payload.scope,
              additionalScopes: payload.additionalScopes,
              role: payload.roleId,
            }),
          ),
        ),
      )
      .handle("withdrawInvite", ({ params }) =>
        asCaller((principal) => problems(memberships.withdrawInvite(principal, params.inviteId))),
      )
      .handle("listTokens", () =>
        asCaller((principal) =>
          problems(tokens.list(principal)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, tokens: value })),
          ),
        ),
      )
      .handle("mintToken", ({ payload }) =>
        asCaller((principal) => problems(tokens.mint(principal, payload))),
      )
      .handle("updateToken", ({ params, payload }) =>
        asCaller((principal) => problems(tokens.update(principal, params.tokenId, payload))),
      )
      .handle("revokeToken", ({ params }) =>
        asCaller((principal) => problems(tokens.revoke(principal, params.tokenId))),
      )
      .handle("listShares", ({ params }) =>
        asCaller((principal) =>
          problems(shares.list(principal, params.orgId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, ...value })),
          ),
        ),
      )
      .handle("createShare", ({ payload }) =>
        asCaller((principal) => problems(shares.create(principal, payload))),
      )
      .handle("revokeShare", ({ params }) =>
        asCaller((principal) => problems(shares.revoke(principal, params.shareId))),
      )
      .handle("check", ({ payload }) =>
        asCaller((principal) =>
          Effect.zipWith(
            problems(authorizer.evaluate(principal, payload.checks)),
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
        ),
      );
  }),
);
