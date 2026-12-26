import { Access, Ids, Permissions } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import type * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import { type CliExit, EXIT, stop, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Input from "./FileInput.ts";
import * as Parents from "./ResourceParentClient.ts";

const membershipRow =
  (roleName: (role: Ids.RoleId) => string) => (membership: Access.Membership) => [
    membership.id,
    membership.person.username,
    roleName(membership.roleId),
    membership.scope,
    Render.when(membership.createdAt),
  ];

const MEMBERSHIP_HEADERS = ["MEMBERSHIP", "PERSON", "ROLE", "SCOPE", "SINCE"];

// A list names the roles it holds, so an organisation's own reads by name rather than by ID.
const showMemberships = Render.answer(Access.MembershipList, (list) => {
  const own = new Map(
    Arr.map(
      Arr.filter(list.roles, (role) => !role.builtIn),
      (role) => [role.id, role.name] as const,
    ),
  );
  return Render.table(
    MEMBERSHIP_HEADERS,
    Arr.map(
      list.memberships,
      membershipRow((role) => own.get(role) ?? Args.roleName(role)),
    ),
  );
});
const showMembership = Render.answer(Access.Membership, (membership) =>
  Render.table(MEMBERSHIP_HEADERS, [membershipRow(Args.roleName)(membership)]),
);

const membershipId = Args.argument("membership", Ids.MembershipId, "Membership ID (mem_...)");

const memberList = Command.make("list", Args.placeFlags, (given) =>
  Effect.flatMap(Args.placeOf(given), (scope) =>
    Calls.read((api) => api.access.listMemberships({ query: { scope } }), showMemberships),
  ),
).pipe(
  Command.withDescription(
    "List who holds a role on the node, an organisation, a project or a unit",
  ),
);

const memberGrant = Command.make(
  "grant",
  {
    person: Args.argument("person", Ids.PersonId, "Person ID (per_...)"),
    role: Args.role,
    ...Args.placeFlags,
  },
  ({ person, role, ...given }) =>
    Effect.flatMap(Args.placeOf(given), (scope) =>
      Calls.send((api) =>
        api.access.grantMembership({ payload: { personId: person, scope, roleId: role } }),
      ),
    ).pipe(Effect.flatMap(showMembership)),
).pipe(
  Command.withDescription(
    "Give a person a role on the node (--node), an organisation, a project or a unit",
  ),
);

const memberUpdate = Command.make(
  "update",
  {
    membership: membershipId,
    ...Args.placeFlags,
    role: Args.roleFlag.pipe(Flag.optional),
  },
  ({ membership, role, ...given }) =>
    Effect.gen(function* () {
      const scope = yield* Args.maybePlace(given);
      if (Option.isNone(scope) && Option.isNone(role)) {
        return yield* usage(
          "pass --role, or --org, --project, --unit or --node to move it, or both",
        );
      }
      const updated = yield* Calls.send((api) =>
        api.access.updateMembership({
          params: { membershipId: membership },
          payload: { ...Args.some("scope", scope), ...Args.some("roleId", role) },
        }),
      );
      return yield* showMembership(updated);
    }),
).pipe(Command.withDescription("Change a membership's role, or move it to another scope"));

const memberRemove = Command.make("remove", { membership: membershipId }, ({ membership }) =>
  Calls.send((api) => api.access.removeMembership({ params: { membershipId: membership } })).pipe(
    Effect.andThen(Render.done(`removed ${membership}`, { membershipId: membership })),
  ),
).pipe(Command.withDescription("Take a role away from a person"));

export const member = Command.make("member").pipe(
  Command.withDescription("Manage who holds which role where"),
  Command.withSubcommands([memberList, memberGrant, memberUpdate, memberRemove]),
);

const roleRow = (role: Access.Role) => [
  role.id,
  role.name,
  String(role.holders),
  role.builtIn ? "built-in" : String(role.revision),
  role.permissions.length === 0 ? "-" : Arr.join(role.permissions, ", "),
];

const ROLE_HEADERS = ["ROLE", "NAME", "HOLDERS", "REVISION", "PERMISSIONS"];

const showRoles = Render.answer(Access.RoleList, (list) =>
  Render.table(ROLE_HEADERS, Arr.map(list.roles, roleRow)),
);
const showRole = Render.answer(Access.Role, (role) => Render.table(ROLE_HEADERS, [roleRow(role)]));

const PERMISSION_HELP = `one of ${Arr.join(Permissions.PERMISSION_IDS, ", ")}; each brings what it includes, and node.*, people.* and node.access are for the node's own roles only`;

const permissionsFlag = (name: string, description: string) =>
  Flag.String(name).pipe(
    Flag.withMetavar("PERMISSION"),
    Flag.withDescription(`${description}: ${PERMISSION_HELP} (repeatable)`),
    Flag.atLeast(0),
    Flag.mapEffect((given) =>
      Effect.forEach(given, Args.parse(Access.Permission, `--${name}`), { concurrency: 1 }),
    ),
  );

/** `held` without `removed` and whatever includes it: nothing is kept that would bring it back. */
const without = (
  held: ReadonlyArray<Access.Permission>,
  removed: ReadonlyArray<Access.Permission>,
) =>
  Arr.filter(held, (each) => Arr.every(removed, (gone) => !Permissions.closed([each]).has(gone)));

const roleId = Args.argument("role", Ids.RoleId, "Role ID (rol_...)");

/** Where a role lives: an organisation, or the node itself. */
type Home = Ids.OrgId | typeof Access.NODE_SCOPE;

const nodeFlag = Flag.Boolean("node").pipe(
  Flag.withDescription("The node's own, in place of --org"),
  Flag.withDefault(false),
);

const homeFlags = { org: Args.orgFlag.pipe(Flag.optional), node: nodeFlag };

interface HomeGiven {
  readonly org: Option.Option<Ids.OrgId>;
  readonly node: boolean;
}

const maybeHome = ({ org, node }: HomeGiven): Effect.Effect<Option.Option<Home>, CliExit> => {
  if (Option.isSome(org) && node) return usage("pass --org or --node, not both");
  return Effect.succeed(node ? Option.some(Access.NODE_SCOPE) : org);
};

const homeOf = (given: HomeGiven) =>
  Effect.flatMap(maybeHome(given), (home) =>
    Option.match(home, { onNone: () => usage("pass --org or --node"), onSome: Effect.succeed }),
  );

const homeName = (home: Home) => (home === Access.NODE_SCOPE ? "the node" : home);

const listRoles = (api: Client.V1, home: Home) =>
  home === Access.NODE_SCOPE
    ? api.access.listNodeRoles()
    : api.access.listRoles({ params: { orgId: home } });

/** The node's when `--node` says so, else the organisation the role belongs to. */
const roleHome = (api: Client.V1, role: Ids.RoleId, node: boolean) =>
  node ? Effect.succeed<Home>(Access.NODE_SCOPE) : Parents.orgOf(api, role);

/** One of the roles `home` can grant, built-in ones included. */
const roleOf = (api: Client.V1, home: Home, role: Ids.RoleId) =>
  listRoles(api, home).pipe(
    Effect.flatMap((list) =>
      Option.match(
        Arr.findFirst(list.roles, (one) => one.id === role),
        {
          onNone: () => stop(EXIT.notFound, `error: no role ${role} in ${homeName(home)}`),
          onSome: Effect.succeed,
        },
      ),
    ),
  );

const roleList = Command.make("list", homeFlags, (given) =>
  Effect.flatMap(homeOf(given), (home) => Calls.read((api) => listRoles(api, home), showRoles)),
).pipe(
  Command.withDescription(
    "List the roles an organisation, or the node (--node), can grant, built-in ones included",
  ),
);

const roleCreate = Command.make(
  "create",
  {
    ...homeFlags,
    name: Args.name("Role name"),
    permissions: permissionsFlag("permission", "A permission the role holds"),
  },
  ({ name, permissions, ...where }) =>
    Effect.gen(function* () {
      const home = yield* homeOf(where);
      const created = yield* Calls.send((api) =>
        home === Access.NODE_SCOPE
          ? api.access.createNodeRole({ payload: { name, permissions } })
          : api.access.createRole({ params: { orgId: home }, payload: { name, permissions } }),
      );
      return yield* showRole(created);
    }),
).pipe(
  Command.withDescription(
    "Create a role in an organisation, or on the node (--node), holding the permissions given; with none it only sees where it is held",
  ),
);

const BUILT_IN: ReadonlySet<Ids.RoleId> = new Set(
  Arr.map(Access.BUILT_IN_ROLES, (builtIn) => builtIn.id),
);

const roleDuplicate = Command.make(
  "duplicate",
  { role: roleId, ...homeFlags, name: Args.name("The copy's name") },
  ({ role, name, ...where }) =>
    Effect.gen(function* () {
      const given = yield* maybeHome(where);
      if (Option.isNone(given) && BUILT_IN.has(role)) {
        return yield* usage("pass --org or --node: a built-in role belongs to neither");
      }
      const copy = yield* Calls.send((api) =>
        Effect.flatMap(
          Option.match(given, {
            onNone: () => Parents.orgOf(api, role),
            onSome: Effect.succeed<Home>,
          }),
          (home) =>
            home === Access.NODE_SCOPE
              ? api.access.duplicateNodeRole({ params: { roleId: role }, payload: { name } })
              : api.access.duplicateRole({
                  params: { orgId: home, roleId: role },
                  payload: { name },
                }),
        ),
      );
      return yield* showRole(copy);
    }),
).pipe(
  Command.withDescription(
    "Copy a role, built-in ones included, to edit the copy; --org or --node says where the copy goes",
  ),
);

const roleUpdate = Command.make(
  "update",
  {
    role: roleId,
    node: nodeFlag,
    name: Args.name("New role name").pipe(Flag.optional),
    add: permissionsFlag("add", "A permission to add, which you hold wherever the role is held"),
    remove: permissionsFlag("remove", "A permission to take away, with any held that includes it"),
    revision: Args.revision,
  },
  ({ role, node, name, add, remove, revision }) =>
    Option.isNone(name) && add.length === 0 && remove.length === 0
      ? usage("pass --name, --add or --remove")
      : Calls.send((api) =>
          Effect.gen(function* () {
            const home = yield* roleHome(api, role, node);
            const current = yield* roleOf(api, home, role);
            const payload = {
              name: Option.getOrElse(name, () => current.name),
              permissions: [...without(current.permissions, remove), ...add],
              revision: Option.getOrElse(revision, () => current.revision),
            };
            return yield* home === Access.NODE_SCOPE
              ? api.access.updateNodeRole({ params: { roleId: role }, payload })
              : api.access.updateRole({ params: { orgId: home, roleId: role }, payload });
          }),
        ).pipe(Effect.flatMap(showRole)),
).pipe(
  Command.withDescription(
    "Rename a role, or add and take away permissions; what it holds already can stay, held by you or not",
  ),
);

const roleDelete = Command.make("delete", { role: roleId, node: nodeFlag }, ({ role, node }) =>
  Calls.send((api) =>
    Effect.flatMap(roleHome(api, role, node), (home) =>
      home === Access.NODE_SCOPE
        ? api.access.deleteNodeRole({ params: { roleId: role } })
        : api.access.deleteRole({ params: { orgId: home, roleId: role } }),
    ),
  ).pipe(Effect.andThen(Render.done(`deleted ${role}`, { roleId: role }))),
).pipe(Command.withDescription("Delete a custom role"));

export const role = Command.make("role").pipe(
  Command.withDescription("Manage the custom roles of an organisation or of the node"),
  Command.withSubcommands([roleList, roleCreate, roleDuplicate, roleUpdate, roleDelete]),
);

const invitedTo = (invite: Access.Invite) =>
  Arr.join([invite.scope, ...(invite.additionalScopes ?? [])], ", ");

const inviteRow = (invite: Access.Invite) => [
  invite.id,
  Args.roleName(invite.roleId),
  invitedTo(invite),
  invite.state,
  Render.when(invite.expiresAt),
];

const showInvites = Render.answer(Access.InviteList, (list) =>
  Render.table(["INVITE", "ROLE", "SCOPE", "STATE", "EXPIRES"], Arr.map(list.invites, inviteRow)),
);

const showCreatedInvite = Render.answer(Access.InviteCreated, (created) => [
  `invited to ${invitedTo(created.invite)} as ${Args.roleName(created.invite.roleId)} (${created.invite.id}, expires ${Render.when(created.invite.expiresAt)})`,
  `code (shown once): ${created.code}`,
]);

const showPreview = Render.answer(Access.InvitePreview, (preview) =>
  Render.fields([
    ["organisation", Render.orDash(preview.organisationName)],
    ["role", preview.roleName],
    ["place", preview.scope === Access.NODE_SCOPE ? "the node" : Render.orDash(preview.scopeName)],
    ...Arr.map(preview.additionalScopeNames ?? [], (name) => ["and", Render.orDash(name)] as const),
    ["expires", Render.when(preview.expiresAt)],
  ]),
);

const code = Input.secretFlags("code", "the invite code");

const inviteList = Command.make("list", homeFlags, (given) =>
  Effect.flatMap(homeOf(given), (home) =>
    Calls.read(
      (api) =>
        home === Access.NODE_SCOPE
          ? api.access.listNodeInvites()
          : api.access.listInvites({ params: { orgId: home } }),
      showInvites,
    ),
  ),
).pipe(Command.withDescription("List an organisation's invites, or the node's (--node)"));

const also = Flag.String("also").pipe(
  Flag.withMetavar("SCOPE"),
  Flag.withDescription(
    "Another place the same invite joins, beside --project or --unit: project:prj_... or unit:unt_... of the same organisation (repeatable, up to 19)",
  ),
  Flag.atLeast(0),
  Flag.mapEffect((given) =>
    Effect.forEach(given, Args.parse(Access.Scope, "--also"), { concurrency: 1 }),
  ),
);

const decodeInvite = Schema.decodeEffect(Access.InviteCreate);

const inviteCreate = Command.make(
  "create",
  { role: Args.role, ...Args.placeFlags, also },
  ({ also: additionalScopes, role, ...given }) =>
    Effect.gen(function* () {
      const scope = yield* Args.placeOf(given);
      const payload = yield* decodeInvite({
        scope,
        ...(additionalScopes.length === 0 ? {} : { additionalScopes }),
        roleId: role,
      }).pipe(Effect.catch((error) => usage(`--also: ${error.message}`)));
      const created = yield* Calls.send((api) => api.access.createInvite({ payload }));
      return yield* showCreatedInvite(created);
    }),
).pipe(
  Command.withDescription(
    "Invite someone to a role at an organisation, at one or more projects and units, or on the node itself with --node (the code is shown once)",
  ),
);

const inviteWithdraw = Command.make(
  "withdraw",
  {
    invite: Args.argument("invite", Ids.InviteId, "Invite ID (inv_...)"),
  },
  ({ invite }) =>
    Calls.send((api) => api.access.withdrawInvite({ params: { inviteId: invite } })).pipe(
      Effect.andThen(Render.done(`withdrew ${invite}`, { inviteId: invite })),
    ),
).pipe(Command.withDescription("Withdraw an invite nobody has taken yet"));

const inviteRemove = Command.make(
  "remove",
  {
    invite: Args.argument("invite", Ids.InviteId, "Invite ID (inv_...)"),
    ...homeFlags,
  },
  ({ invite, ...given }) =>
    Effect.flatMap(homeOf(given), (home) =>
      Calls.send((api) =>
        home === Access.NODE_SCOPE
          ? api.access.removeNodeInvite({ params: { inviteId: invite } })
          : api.access.removeInvite({ params: { orgId: home, inviteId: invite } }),
      ),
    ).pipe(Effect.andThen(Render.done(`removed ${invite}`, { inviteId: invite }))),
).pipe(
  Command.withDescription(
    "Remove a used, withdrawn or expired invite from the list (withdraw a pending one first)",
  ),
);

const inviteClear = Command.make("clear", homeFlags, (given) =>
  Effect.flatMap(homeOf(given), (home) =>
    Calls.send((api) =>
      home === Access.NODE_SCOPE
        ? api.access.clearNodeInvites()
        : api.access.clearInvites({ params: { orgId: home } }),
    ),
  ).pipe(
    Effect.flatMap(({ removed }) =>
      Render.done(`removed ${removed} finished invite${removed === 1 ? "" : "s"}`, { removed }),
    ),
  ),
).pipe(
  Command.withDescription(
    "Remove every used, withdrawn and expired invite of an organisation, or the node's (--node)",
  ),
);

const invitePreview = Command.make("preview", code, (source) =>
  Effect.flatMap(Input.requiredSecret("code", source), (secret) =>
    Calls.read(
      (api) => api.auth.previewInvite({ query: { code: Redacted.value(secret) } }),
      showPreview,
    ),
  ),
).pipe(Command.withDescription("Show what an invite code joins, without taking it"));

const inviteAccept = Command.make("accept", { ...code }, ({ ...source }) =>
  Effect.flatMap(Input.requiredSecret("code", source), (secret) =>
    Calls.send((api) => api.auth.acceptInvite({ payload: { code: Redacted.value(secret) } })),
  ).pipe(Effect.flatMap(showMembership)),
).pipe(Command.withDescription("Take an invite as the signed-in person"));

export const invite = Command.make("invite").pipe(
  Command.withDescription("Invite people into an organisation, or onto the node"),
  Command.withSubcommands([
    inviteList,
    inviteCreate,
    inviteWithdraw,
    inviteRemove,
    inviteClear,
    invitePreview,
    inviteAccept,
  ]),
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

const shareList = Command.make("list", { org: Args.orgFlag }, ({ org }) =>
  Calls.read((api) => api.access.listShares({ params: { orgId: org } }), showShares),
).pipe(Command.withDescription("List outgoing and incoming server shares for an organisation"));

const shareCreate = Command.make(
  "create",
  {
    unit: Args.unitFlag,
    to: Args.flag("to", Ids.OrgId, "Organisation (org_...) receiving the share"),
  },
  ({ unit, to }) =>
    Calls.send((api) =>
      api.access.createShare({
        payload: { scope: Access.unitScope(unit), receivingOrgId: to },
      }),
    ).pipe(Effect.flatMap(showShare)),
).pipe(
  Command.withDescription(
    "Allow another organisation's servers to start after this server without granting read access",
  ),
);

const shareRevoke = Command.make(
  "revoke",
  { share: Args.argument("share", Ids.ShareId, "Share ID (shr_...)") },
  ({ share }) =>
    Calls.send((api) => api.access.revokeShare({ params: { shareId: share } })).pipe(
      Effect.andThen(Render.done(`revoked ${share}`, { shareId: share })),
    ),
).pipe(Command.withDescription("Revoke a share"));

export const share = Command.make("share").pipe(
  Command.withDescription("Share a server with another organisation for start ordering"),
  Command.withSubcommands([shareList, shareCreate, shareRevoke]),
);
