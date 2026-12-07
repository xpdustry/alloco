import { Access, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Struct from "effect/Struct";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import type * as Client from "./Client.ts";
import { EXIT, stop, usage } from "./Exit.ts";
import * as Input from "./Input.ts";
import * as Render from "./Render.ts";

const membershipRow = (membership: Access.Membership) => [
  membership.id,
  membership.person.username,
  Args.roleName(membership.roleId),
  membership.scope,
  Render.when(membership.createdAt),
];

const MEMBERSHIP_HEADERS = ["MEMBERSHIP", "PERSON", "ROLE", "SCOPE", "SINCE"];

const showMemberships = Render.answer(Access.MembershipList, (list) =>
  Render.table(MEMBERSHIP_HEADERS, Arr.map(list.memberships, membershipRow)),
);
const showMembership = Render.answer(Access.Membership, (membership) =>
  Render.table(MEMBERSHIP_HEADERS, [membershipRow(membership)]),
);

const membershipId = Args.argument("membership", Ids.MembershipId, "Membership ID (mem_...)");

const memberList = Command.make("list", { scope: Args.scope }, ({ scope }) =>
  Calls.read((api) => api.access.listMemberships({ query: { scope } }), showMemberships),
).pipe(Command.withDescription("List who holds a role at a scope"));

const memberGrant = Command.make(
  "grant",
  {
    scope: Args.scope,
    person: Args.argument("person", Ids.PersonId, "Person ID (per_...)"),
    role: Args.role,
    approval: Calls.approval,
  },
  ({ scope, person, role, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.access.grantMembership({ headers, payload: { personId: person, scope, roleId: role } }),
    ).pipe(Effect.flatMap(showMembership)),
).pipe(Command.withDescription("Give a person a role at a scope"));

const memberUpdate = Command.make(
  "update",
  {
    membership: membershipId,
    scope: Args.flag("scope", Access.Scope, "Move it to org:<id>, project:<id>, or unit:<id>").pipe(
      Flag.optional,
    ),
    role: Args.roleFlag.pipe(Flag.optional),
    approval: Calls.approval,
  },
  ({ membership, scope, role, approval }) =>
    Option.isNone(scope) && Option.isNone(role)
      ? usage("pass --scope, --role, or both")
      : Calls.send(approval, (api, headers) =>
          api.access.updateMembership({
            params: { membershipId: membership },
            headers,
            payload: { ...Args.some("scope", scope), ...Args.some("roleId", role) },
          }),
        ).pipe(Effect.flatMap(showMembership)),
).pipe(Command.withDescription("Change a membership's role or scope"));

const memberRemove = Command.make(
  "remove",
  { membership: membershipId, approval: Calls.approval },
  ({ membership, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.access.removeMembership({ params: { membershipId: membership }, headers }),
    ).pipe(Effect.andThen(Render.done(`removed ${membership}`, { membershipId: membership }))),
).pipe(Command.withDescription("Take a role away from a person"));

export const member = Command.make("member").pipe(
  Command.withDescription("Manage who holds which role where"),
  Command.withSubcommands([memberList, memberGrant, memberUpdate, memberRemove]),
);

const CATEGORIES = Struct.keys(Access.Levels.fields);

const roleRow = (role: Access.Role) => [
  role.id,
  role.name,
  ...Arr.map(CATEGORIES, (category) => role.levels[category]),
  String(role.holders),
  role.builtIn ? "built-in" : String(role.revision),
];

const ROLE_HEADERS = [
  "ROLE",
  "NAME",
  ...Arr.map(CATEGORIES, Str.toUpperCase),
  "HOLDERS",
  "REVISION",
];

const showRoles = Render.answer(Access.RoleList, (list) =>
  Render.table(ROLE_HEADERS, Arr.map(list.roles, roleRow)),
);
const showRole = Render.answer(Access.Role, (role) => Render.table(ROLE_HEADERS, [roleRow(role)]));

const levels = Args.pairs(
  "level",
  "CATEGORY=LEVEL",
  `A category's level, one of ${Arr.join(Access.Level.literals, ", ")}; categories: ${Arr.join(CATEGORIES, ", ")}`,
  Schema.String,
  Access.Levels.mapFields(Struct.map(Schema.optionalKey)),
);

const NO_LEVELS = Record.fromIterableWith(CATEGORIES, (category) => [category, "none"] as const);

const decodeLevels = Args.parse(Access.Levels);

const roleId = Args.argument("role", Ids.RoleId, "Role ID (rol_...)");

/** One of the organisation's roles, built-in ones included. */
const roleOf = (api: Client.V1, org: Ids.OrgId, role: Ids.RoleId) =>
  api.access.listRoles({ params: { orgId: org } }).pipe(
    Effect.flatMap((list) =>
      Option.match(
        Arr.findFirst(list.roles, (one) => one.id === role),
        {
          onNone: () => stop(EXIT.notFound, `error: no role ${role} in ${org}`),
          onSome: Effect.succeed,
        },
      ),
    ),
  );

const roleList = Command.make("list", { org: Args.org }, ({ org }) =>
  Calls.read((api) => api.access.listRoles({ params: { orgId: org } }), showRoles),
).pipe(Command.withDescription("List the roles an organisation can grant, built-in ones included"));

const roleCreate = Command.make(
  "create",
  { org: Args.org, name: Args.name("Role name"), levels, approval: Calls.approval },
  ({ org, name, levels: given, approval }) =>
    decodeLevels({ ...NO_LEVELS, ...Option.getOrElse(given, () => ({})) }).pipe(
      Effect.flatMap((levels) =>
        Calls.send(approval, (api, headers) =>
          api.access.createRole({ params: { orgId: org }, headers, payload: { name, levels } }),
        ),
      ),
      Effect.flatMap(showRole),
    ),
).pipe(Command.withDescription("Create a role; categories left out get none"));

const roleDuplicate = Command.make(
  "duplicate",
  { org: Args.org, role: roleId, name: Args.name("The copy's name"), approval: Calls.approval },
  ({ org, role, name, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.access.duplicateRole({
        params: { orgId: org, roleId: role },
        headers,
        payload: { name },
      }),
    ).pipe(Effect.flatMap(showRole)),
).pipe(Command.withDescription("Copy a role, built-in ones included, to edit the copy"));

const roleUpdate = Command.make(
  "update",
  {
    org: Args.org,
    role: roleId,
    name: Args.name("New role name").pipe(Flag.optional),
    levels,
    revision: Args.revision,
    approval: Calls.approval,
  },
  ({ org, role, name, levels: given, revision, approval }) =>
    Option.isNone(name) && Option.isNone(given)
      ? usage("pass --name, --level, or both")
      : Calls.send(approval, (api, headers) =>
          Effect.flatMap(roleOf(api, org, role), (current) =>
            api.access.updateRole({
              params: { orgId: org, roleId: role },
              headers,
              payload: {
                name: Option.getOrElse(name, () => current.name),
                levels: { ...current.levels, ...Option.getOrElse(given, () => ({})) },
                revision: Option.getOrElse(revision, () => current.revision),
              },
            }),
          ),
        ).pipe(Effect.flatMap(showRole)),
).pipe(Command.withDescription("Rename a role or change some of its levels"));

const roleDelete = Command.make(
  "delete",
  { org: Args.org, role: roleId, approval: Calls.approval },
  ({ org, role, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.access.deleteRole({ params: { orgId: org, roleId: role }, headers }),
    ).pipe(Effect.andThen(Render.done(`deleted ${role}`, { roleId: role }))),
).pipe(Command.withDescription("Delete a custom role"));

export const role = Command.make("role").pipe(
  Command.withDescription("Manage an organisation's custom roles"),
  Command.withSubcommands([roleList, roleCreate, roleDuplicate, roleUpdate, roleDelete]),
);

const inviteRow = (invite: Access.Invite) => [
  invite.id,
  Args.roleName(invite.roleId),
  invite.scope,
  invite.state,
  Render.when(invite.expiresAt),
];

const showInvites = Render.answer(Access.InviteList, (list) =>
  Render.table(["INVITE", "ROLE", "SCOPE", "STATE", "EXPIRES"], Arr.map(list.invites, inviteRow)),
);

const showCreatedInvite = Render.answer(Access.InviteCreated, (created) => [
  `invited to ${created.invite.scope} as ${Args.roleName(created.invite.roleId)} (${created.invite.id}, expires ${Render.when(created.invite.expiresAt)})`,
  `code (shown once): ${created.code}`,
]);

const showPreview = Render.answer(Access.InvitePreview, (preview) =>
  Render.fields([
    ["organisation", preview.organisationName],
    ["role", preview.roleName],
    ["place", Render.orDash(preview.scopeName)],
    ["expires", Render.when(preview.expiresAt)],
  ]),
);

const code = Input.secretFlags("code", "the invite code");

const inviteList = Command.make("list", { org: Args.org }, ({ org }) =>
  Calls.read((api) => api.access.listInvites({ params: { orgId: org } }), showInvites),
).pipe(Command.withDescription("List an organisation's invites"));

const inviteCreate = Command.make(
  "create",
  { scope: Args.scope, role: Args.role, approval: Calls.approval },
  ({ scope, role, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.access.createInvite({ headers, payload: { scope, roleId: role } }),
    ).pipe(Effect.flatMap(showCreatedInvite)),
).pipe(Command.withDescription("Invite someone to a role at a scope (the code is shown once)"));

const inviteWithdraw = Command.make(
  "withdraw",
  {
    invite: Args.argument("invite", Ids.InviteId, "Invite ID (inv_...)"),
    approval: Calls.approval,
  },
  ({ invite, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.access.withdrawInvite({ params: { inviteId: invite }, headers }),
    ).pipe(Effect.andThen(Render.done(`withdrew ${invite}`, { inviteId: invite }))),
).pipe(Command.withDescription("Withdraw an invite nobody has taken yet"));

const invitePreview = Command.make("preview", code, (source) =>
  Effect.flatMap(Input.requiredSecret("code", source), (secret) =>
    Calls.read(
      (api) => api.auth.previewInvite({ query: { code: Redacted.value(secret) } }),
      showPreview,
    ),
  ),
).pipe(Command.withDescription("Show what an invite code joins, without taking it"));

const inviteAccept = Command.make(
  "accept",
  { ...code, approval: Calls.approval },
  ({ approval, ...source }) =>
    Effect.flatMap(Input.requiredSecret("code", source), (secret) =>
      Calls.send(approval, (api, headers) =>
        api.auth.acceptInvite({ headers, payload: { code: Redacted.value(secret) } }),
      ),
    ).pipe(Effect.flatMap(showMembership)),
).pipe(Command.withDescription("Take an invite as the signed-in person"));

export const invite = Command.make("invite").pipe(
  Command.withDescription("Invite people into an organisation"),
  Command.withSubcommands([inviteList, inviteCreate, inviteWithdraw, invitePreview, inviteAccept]),
);

const shareRow = (direction: string) => (share: Access.Share) => [
  share.id,
  direction,
  share.name,
  share.scope,
  direction === "outgoing" ? share.receivingOrganisationId : share.sourceOrganisationName,
  share.revokedAt === null
    ? Render.when(share.createdAt)
    : `revoked ${Render.when(share.revokedAt)}`,
];

const showShares = Render.answer(Access.SharesOverview, (overview) =>
  Render.table(
    ["SHARE", "DIRECTION", "SERVER", "SCOPE", "WITH", "SINCE"],
    [
      ...Arr.map(overview.outgoing, shareRow("outgoing")),
      ...Arr.map(overview.incoming, shareRow("incoming")),
    ],
  ),
);

const showShare = Render.answer(Access.Share, (share) => [
  `shared ${share.name} (${share.scope}) with ${share.receivingOrganisationId} as ${share.id}`,
]);

const shareList = Command.make("list", { org: Args.org }, ({ org }) =>
  Calls.read((api) => api.access.listShares({ params: { orgId: org } }), showShares),
).pipe(Command.withDescription("List what an organisation shares, and what is shared with it"));

const shareCreate = Command.make(
  "create",
  {
    unit: Args.unit,
    to: Args.flag("to", Ids.OrgId, "Organisation (org_...) receiving the share"),
    approval: Calls.approval,
  },
  ({ unit, to, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.access.createShare({
        headers,
        payload: { scope: Access.unitScope(unit), receivingOrgId: to },
      }),
    ).pipe(Effect.flatMap(showShare)),
).pipe(
  Command.withDescription(
    "Let another organisation's servers start after this one; it reads nothing of it",
  ),
);

const shareRevoke = Command.make(
  "revoke",
  { share: Args.argument("share", Ids.ShareId, "Share ID (shr_...)"), approval: Calls.approval },
  ({ share, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.access.revokeShare({ params: { shareId: share }, headers }),
    ).pipe(Effect.andThen(Render.done(`revoked ${share}`, { shareId: share }))),
).pipe(Command.withDescription("Revoke a share"));

export const share = Command.make("share").pipe(
  Command.withDescription("Share a server with another organisation for start ordering"),
  Command.withSubcommands([shareList, shareCreate, shareRevoke]),
);
