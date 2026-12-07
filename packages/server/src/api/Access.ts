import { Api } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { Authorizer } from "#access/Authorizer.ts";
import { Memberships } from "#access/Memberships.ts";
import { Organisations } from "#access/Organisations.ts";
import { Roles } from "#access/Roles.ts";
import { Shares } from "#access/Shares.ts";
import { Tokens } from "#access/Tokens.ts";

import { approved, asCaller } from "./Callers.ts";
import { problems, settled } from "./ProblemMap.ts";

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

    return handlers
      .handle("listOrganisations", () =>
        asCaller((principal) =>
          problems(organisations.list(principal)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, organisations: value })),
          ),
        ),
      )
      .handle("createOrganisation", ({ headers, payload }) =>
        asCaller((principal) =>
          settled(organisations.create(principal, payload, approved(headers))),
        ),
      )
      .handle("getOrganisation", ({ params }) =>
        asCaller((principal) =>
          problems(organisations.get(principal, params.orgId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, organisation: value })),
          ),
        ),
      )
      .handle("updateOrganisation", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(organisations.update(principal, params.orgId, payload, approved(headers))),
        ),
      )
      .handle("deleteOrganisation", ({ headers, params }) =>
        asCaller((principal) =>
          settled(organisations.delete(principal, params.orgId, approved(headers))),
        ),
      )
      .handle("setBudget", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(organisations.setBudget(principal, params.orgId, payload, approved(headers))),
        ),
      )
      .handle("setRecipePolicy", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(
            organisations.setRecipePolicy(principal, params.orgId, payload, approved(headers)),
          ),
        ),
      )
      .handle("addPortRange", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(organisations.addPortRange(principal, params.orgId, payload, approved(headers))),
        ),
      )
      .handle("setPortRanges", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(organisations.setPortRanges(principal, params.orgId, payload, approved(headers))),
        ),
      )
      .handle("releasePortRange", ({ headers, params }) =>
        asCaller((principal) =>
          settled(
            organisations.releasePortRange(
              principal,
              params.orgId,
              params.rangeId,
              approved(headers),
            ),
          ),
        ),
      )
      .handle("listRoles", ({ params }) =>
        asCaller((principal) =>
          problems(roles.list(principal, params.orgId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, roles: value })),
          ),
        ),
      )
      .handle("createRole", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(roles.create(principal, params.orgId, payload, approved(headers))),
        ),
      )
      .handle("duplicateRole", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(
            roles.duplicate(
              principal,
              params.orgId,
              params.roleId,
              payload.name,
              approved(headers),
            ),
          ),
        ),
      )
      .handle("updateRole", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(roles.update(principal, params.orgId, params.roleId, payload, approved(headers))),
        ),
      )
      .handle("deleteRole", ({ headers, params }) =>
        asCaller((principal) =>
          settled(roles.delete(principal, params.orgId, params.roleId, approved(headers))),
        ),
      )
      .handle("listMemberships", ({ query }) =>
        asCaller((principal) =>
          problems(memberships.list(principal, query.scope)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, memberships: value })),
          ),
        ),
      )
      .handle("grantMembership", ({ headers, payload }) =>
        asCaller((principal) =>
          settled(
            memberships.grant(
              principal,
              { person: payload.personId, scope: payload.scope, role: payload.roleId },
              approved(headers),
            ),
          ),
        ),
      )
      .handle("updateMembership", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(
            memberships.update(
              principal,
              params.membershipId,
              { scope: payload.scope, role: payload.roleId },
              approved(headers),
            ),
          ),
        ),
      )
      .handle("removeMembership", ({ headers, params }) =>
        asCaller((principal) =>
          settled(memberships.remove(principal, params.membershipId, approved(headers))),
        ),
      )
      .handle("listInvites", ({ params }) =>
        asCaller((principal) =>
          problems(memberships.invites(principal, params.orgId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, invites: value })),
          ),
        ),
      )
      .handle("createInvite", ({ headers, payload }) =>
        asCaller((principal) =>
          settled(
            memberships.createInvite(
              principal,
              { scope: payload.scope, role: payload.roleId },
              approved(headers),
            ),
          ),
        ),
      )
      .handle("withdrawInvite", ({ headers, params }) =>
        asCaller((principal) =>
          settled(memberships.withdrawInvite(principal, params.inviteId, approved(headers))),
        ),
      )
      .handle("listTokens", () =>
        asCaller((principal) =>
          problems(tokens.list(principal)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, tokens: value })),
          ),
        ),
      )
      .handle("mintToken", ({ headers, payload }) =>
        asCaller((principal) => settled(tokens.mint(principal, payload, approved(headers)))),
      )
      .handle("updateToken", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(tokens.update(principal, params.tokenId, payload, approved(headers))),
        ),
      )
      .handle("revokeToken", ({ headers, params }) =>
        asCaller((principal) =>
          settled(tokens.revoke(principal, params.tokenId, approved(headers))),
        ),
      )
      .handle("listRequests", () =>
        asCaller((principal) =>
          problems(tokens.requests(principal)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, requests: value })),
          ),
        ),
      )
      .handle("listAllowances", () =>
        asCaller((principal) =>
          problems(tokens.allowances(principal)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, allowances: value })),
          ),
        ),
      )
      .handle("decideRequest", ({ headers, params, payload }) =>
        asCaller((principal) =>
          problems(
            tokens
              .decide(principal, params.requestId, payload.decision, approved(headers))
              .pipe(Effect.catchTags({ ApprovalRequired: Effect.die })),
          ),
        ),
      )
      .handle("listShares", ({ params }) =>
        asCaller((principal) =>
          problems(shares.list(principal, params.orgId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, ...value })),
          ),
        ),
      )
      .handle("createShare", ({ headers, payload }) =>
        asCaller((principal) => settled(shares.create(principal, payload, approved(headers)))),
      )
      .handle("revokeShare", ({ headers, params }) =>
        asCaller((principal) =>
          settled(shares.revoke(principal, params.shareId, approved(headers))),
        ),
      )
      .handle("check", ({ payload }) =>
        asCaller((principal) => problems(authorizer.evaluate(principal, payload.checks))),
      );
  }),
);
