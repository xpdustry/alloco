import { Access, Ids, Printable, System, TokenExtension } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  CHANGES,
  CREATES,
  OrgId,
  READS,
  REMOVES,
  type Refused,
  type V1,
  bundle,
  call,
  change,
  changed,
  defineTool,
  emptied,
  proxyBareTool,
  proxyTool,
  refused,
} from "./ToolHelpers.ts";

const AccessHome = Schema.Struct({
  orgId: Schema.optionalKey(OrgId),
  node: Schema.optionalKey(Schema.Literal(true)),
});
const RoleParams = { orgId: OrgId, roleId: Ids.RoleId };

const accessHome = ({
  orgId,
  node,
}: typeof AccessHome.Type): Effect.Effect<Ids.OrgId | typeof Access.NODE_SCOPE, Refused> => {
  if (orgId !== undefined && node === undefined) return Effect.succeed(orgId);
  if (node !== undefined && orgId === undefined) return Effect.succeed(Access.NODE_SCOPE);
  return Effect.fail(refused(400, "Pass exactly one of `orgId` or `node: true`.", {}));
};

const additionsOf = (texts: ReadonlyArray<string>) =>
  Effect.forEach(
    texts,
    (text) => {
      const addition = TokenExtension.parseAddition(text);
      return addition === undefined
        ? Effect.fail(
            refused(400, `Invalid grant \`${Printable.escape(text)}\`.`, {
              detail:
                TokenExtension.misplaced(text) ??
                "Each grant is `<permission>[:<id>]`: a permission ID as `missing` names it, such as `power.control`, and an org_, prj_ or unt_ ID, or none for the whole node. A permission is asked where it does something: `node.*`, `people.*` and `node.access` only on the whole node, `servers.create` on a project or above.",
            }),
          )
        : Effect.succeed(addition);
    },
    { concurrency: 1 },
  );

const tokenOf = (api: V1, tokenId: Ids.TokenId | undefined) =>
  tokenId === undefined
    ? Effect.flatMap(call(api.auth.me()), (me) =>
        me.tokenId === null
          ? Effect.fail(
              refused(400, "This MCP server runs on a person's session, not a token.", {
                detail: "Pass the `tokenId` of the token to extend.",
              }),
            )
          : Effect.succeed(me.tokenId),
      )
    : Effect.succeed(tokenId);

export const { definitions, handlers } = bundle([
  proxyBareTool("alloco_people_list", READS, {
    description:
      "List accounts on this node to find a personId for alloco_member_grant. Needs `members.read` on the node.",
    success: System.PersonList,
    request: (api) => api.system.listPeople(),
  }),
  proxyTool("alloco_members_list", READS, {
    description:
      "List memberships that apply to or fall within a scope, with the permissions of the roles they hold and the names of the places they are on. Use the membership ID to update or remove one.",
    parameters: Schema.Struct({ scope: Access.Scope }),
    success: Access.MembershipList,
    request: (api, query) => api.access.listMemberships({ query }),
  }),
  defineTool("alloco_member_grant", CREATES, {
    description:
      "Grant an existing person a role on a scope. Find IDs with alloco_people_list and alloco_roles_list. Both the token and its owner must hold every right granted there.",
    parameters: Access.MembershipGrant,
    success: changed(Access.Membership),
    handle: (api, payload) => change(api.access.grantMembership({ payload })),
  }),
  defineTool("alloco_member_update", CHANGES, {
    description:
      "Change a membership's role, move it to another scope, or both. Pass the membershipId from alloco_members_list and only the fields to change.",
    parameters: Schema.Struct({
      membershipId: Ids.MembershipId,
      ...Access.MembershipUpdate.fields,
    }),
    success: changed(Access.Membership),
    handle: (api, { membershipId, ...payload }) =>
      change(api.access.updateMembership({ params: { membershipId }, payload })),
  }),
  defineTool("alloco_member_remove", REMOVES, {
    description: "Remove one membership by ID from alloco_members_list. Other memberships remain.",
    parameters: Schema.Struct({ membershipId: Ids.MembershipId }),
    success: changed(Schema.Null),
    handle: (api, params) => change(emptied(api.access.removeMembership({ params }))),
  }),
  defineTool("alloco_invites_list", READS, {
    description:
      "List invites and their states, without codes. Pass exactly one of `orgId` or `node: true`.",
    parameters: AccessHome,
    success: Access.InviteList,
    handle: (api, place) =>
      Effect.flatMap(accessHome(place), (home) =>
        call(
          home === Access.NODE_SCOPE
            ? api.access.listNodeInvites()
            : api.access.listInvites({ params: { orgId: home } }),
        ),
      ),
  }),
  defineTool("alloco_invite_create", CREATES, {
    description:
      "Invite someone to a role. To join several places, give distinct projects or servers in one organisation as `scope` and `additionalScopes`. Both the token and its owner must hold every right granted at each place. The code is shown only once.",
    parameters: Access.InviteCreate,
    success: changed(Access.InviteCreated),
    handle: (api, payload) =>
      Effect.map(call(api.access.createInvite({ payload })), (result) => ({
        result,
        next: "The invite code is shown only once. Share it privately with the intended recipient.",
      })),
  }),
  defineTool("alloco_invite_withdraw", REMOVES, {
    description: "Withdraw a pending invite by ID from alloco_invites_list, invalidating its code.",
    parameters: Schema.Struct({ inviteId: Ids.InviteId }),
    success: changed(Schema.Null),
    handle: (api, params) => change(emptied(api.access.withdrawInvite({ params }))),
  }),
  defineTool("alloco_invite_remove", REMOVES, {
    description:
      "Remove a used, withdrawn or expired invite from alloco_invites_list. Withdraw a pending invite first. Pass exactly one of `orgId` or `node: true`.",
    parameters: Schema.Struct({ inviteId: Ids.InviteId, ...AccessHome.fields }),
    success: changed(Schema.Null),
    handle: (api, { inviteId, ...place }) =>
      Effect.flatMap(accessHome(place), (home) =>
        change(
          emptied(
            home === Access.NODE_SCOPE
              ? api.access.removeNodeInvite({ params: { inviteId } })
              : api.access.removeInvite({ params: { orgId: home, inviteId } }),
          ),
        ),
      ),
  }),
  defineTool("alloco_invites_clear", REMOVES, {
    description:
      "Remove every used, withdrawn and expired invite. Pending invites stay. Pass exactly one of `orgId` or `node: true`.",
    parameters: AccessHome,
    success: changed(Access.InvitesCleared),
    handle: (api, place) =>
      Effect.flatMap(accessHome(place), (home) =>
        change(
          home === Access.NODE_SCOPE
            ? api.access.clearNodeInvites()
            : api.access.clearInvites({ params: { orgId: home } }),
        ),
      ),
  }),
  defineTool("alloco_roles_list", READS, {
    description:
      "List built-in and custom roles with the permissions they hold, holders and revisions. Pass exactly one of `orgId` or `node: true` for node roles.",
    parameters: AccessHome,
    success: Access.RoleList,
    handle: (api, place) =>
      Effect.flatMap(accessHome(place), (home) =>
        call(
          home === Access.NODE_SCOPE
            ? api.access.listNodeRoles()
            : api.access.listRoles({ params: { orgId: home } }),
        ),
      ),
  }),
  defineTool("alloco_role_create", CREATES, {
    description:
      "Create an organisation role with a name and its permissions (implied permissions are added automatically). Organisation roles cannot include node permissions (`node.*`, `people.*`).",
    parameters: Schema.Struct({ orgId: OrgId, ...Access.RoleInput.fields }),
    success: changed(Access.Role),
    handle: (api, { orgId, ...payload }) =>
      change(api.access.createRole({ params: { orgId }, payload })),
  }),
  defineTool("alloco_role_duplicate", CREATES, {
    description: "Copy an organisation role, including a built-in one, under a new name.",
    parameters: Schema.Struct({ ...RoleParams, ...Access.RoleDuplicate.fields }),
    success: changed(Access.Role),
    handle: (api, { orgId, roleId, ...payload }) =>
      change(api.access.duplicateRole({ params: { orgId, roleId }, payload })),
  }),
  defineTool("alloco_role_update", CHANGES, {
    description:
      "Replace a custom organisation role's name and permissions for all holders. Send the full permission set and its current `revision` from alloco_roles_list. You can only add permissions that you hold on every scope where the role is used; existing permissions can stay.",
    parameters: Schema.Struct({ ...RoleParams, ...Access.RoleUpdate.fields }),
    success: changed(Access.Role),
    handle: (api, { orgId, roleId, ...payload }) =>
      change(api.access.updateRole({ params: { orgId, roleId }, payload })),
  }),
  defineTool("alloco_role_delete", REMOVES, {
    description: "Delete an unused custom organisation role by ID from alloco_roles_list.",
    parameters: Schema.Struct(RoleParams),
    success: changed(Schema.Null),
    handle: (api, params) => change(emptied(api.access.deleteRole({ params }))),
  }),
  proxyTool("alloco_shares_list", READS, {
    description: "List active server shares into and out of an organisation.",
    parameters: Schema.Struct({ orgId: OrgId }),
    success: Access.SharesOverview,
    request: (api, params) => api.access.listShares({ params }),
  }),
  defineTool("alloco_share_create", CREATES, {
    description:
      "Share a server so another organisation's servers can depend on it. Needs `shares.manage` on both the server and the receiving organisation.",
    parameters: Access.ShareCreate,
    success: changed(Access.Share),
    handle: (api, payload) => change(api.access.createShare({ payload })),
  }),
  defineTool("alloco_share_revoke", REMOVES, {
    description:
      "Revoke a server share by ID from alloco_shares_list. Needs `shares.manage` on the server or the receiving organisation.",
    parameters: Schema.Struct({ shareId: Ids.ShareId }),
    success: changed(Schema.Null),
    handle: (api, params) => change(emptied(api.access.revokeShare({ params }))),
  }),
  proxyTool("alloco_capabilities_check", READS, {
    description:
      "Check whether the caller may perform actions, without running them. Each decision is `allow` or `deny`; a `deny` names its `reason` and the `missing` rights (a permission on a scope, a membership, or being a person), and `extendUrl` when the token's owner holds them: hand that link to the owner. A token may do only what both it and its owner hold. Granting roles with alloco_member_grant or alloco_invite_create needs `members.manage` (`node.access` on the node) and every permission the role gives on each scope. `role.update` needs `roles.manage` (`node.access` on the node) and, wherever the role is held, only the permissions the edit adds. Node-wide actions take a permission on `node`: `node.read` for `node.health.read`, `node.operations.read` (node-scoped operations, activity and alerts), `system.read`, `system.builds.read`; `node.orgs` for `org.create`, `org.setBudget`, `org.addPortRange`, `org.releasePortRange`, `org.setPortRanges`, `org.setRecipePolicy`; `node.recipes` for `recipe.write`, `system.builds.update`; `node.settings` for `node.settings.update`, `node.alerts.update`, `gateway.reconcile`, `org.setDomainVerification`, `system.update`; `node.orgs.delete` for `org.delete`. `person.*` takes `members.read`, `people.manage` or `people.impersonate` on `node`. Only a signed-in person can reset passwords or manage tokens and sessions. A token can revoke itself. Before a task needing more than the token holds, build the link with alloco_token_extend_url.",
    parameters: Schema.Struct({ checks: Access.CheckRequest.fields.checks }),
    success: Access.CheckResult,
    request: (api, { checks }) => api.access.check({ payload: { checks } }),
  }),
  defineTool("alloco_token_extend_url", READS, {
    description: `Build a link for the token's owner to review and add grants to the token; nothing is granted until they confirm it. Use before a task needing more permissions (check with alloco_capabilities_check first) or after a 403 without an \`extendUrl\`. A link cannot grant permissions the owner does not have.`,
    parameters: Schema.Struct({
      add: Schema.Array(
        Schema.String.annotate({
          description:
            "`<permission>[:<id>]`: permission ID such as `power.control` or `files.read`, with an `org_`, `prj_`, or `unt_` ID, or omit the ID for the `node` scope (`node.*`, `people.*`, and `node.access` are node-only).",
        }),
      )
        .check(Schema.isMinLength(1))
        .annotate({
          description: `Grants to request (up to ${TokenExtension.MAX_ADDITIONS}, unique).`,
        }),
      reason: Schema.optionalKey(
        Schema.String.annotate({
          description: `Single-line explanation shown to the owner (up to ${TokenExtension.MAX_REASON_LENGTH} characters).`,
        }),
      ),
      tokenId: Schema.optionalKey(
        Ids.TokenId.annotate({
          description: "Token ID (like tok_k7m4t9); defaults to the calling token.",
        }),
      ),
    }),
    success: Schema.Struct({ url: Schema.String, next: Schema.String }),
    handle: Effect.fn("mcp.token_extend_url")(function* (api, { add, reason, tokenId }, origin) {
      const additions = yield* additionsOf(add);
      const token = yield* tokenOf(api, tokenId);
      const reached = yield* origin;
      const url = TokenExtension.build(
        { tokenId: token, add: additions, reason: reason ?? null },
        reached,
      );
      if (url === undefined) {
        return yield* Effect.fail(
          refused(
            400,
            TokenExtension.fitsOneLink(additions)
              ? "These grants do not form a valid extension link."
              : `Ask for at most ${TokenExtension.MAX_ADDITIONS} permissions at once.`,
            {},
          ),
        );
      }
      return {
        url,
        next: "Ask the token's owner to review the permissions at this link. Retry after approval.",
      };
    }),
  }),
]);
