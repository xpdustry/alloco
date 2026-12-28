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
import * as Res from "./CliResource.ts";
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

const showMembership = Render.answer(Access.Membership, (m) =>
  Render.table(MEMBERSHIP_HEADERS, [membershipRow(Args.roleName)(m)]),
);

const membershipId = Args.argument("membership", Ids.MembershipId, "Membership ID (mem_...)");

export const member = Res.group("member", "Manage who holds which role where", [
  Command.make("list", Args.placeFlags, (given) =>
    Effect.flatMap(Args.placeOf(given), (scope) =>
      Calls.read((api) => api.access.listMemberships({ query: { scope } }), showMemberships),
    ),
  ).pipe(
    Command.withDescription(
      "List who holds a role on the node, an organisation, a project or a unit",
    ),
  ),
  Command.make(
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
  ),
  Command.make(
    "update",
    { membership: membershipId, ...Args.placeFlags, role: Args.roleFlag.pipe(Flag.optional) },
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
            payload: Args.pickSome({ scope, roleId: role }),
          }),
        );
        return yield* showMembership(updated);
      }),
  ).pipe(Command.withDescription("Change a membership's role, or move it to another scope")),
  Res.deleteCmd(
    "remove",
    "Take a role away from a person",
    { membership: membershipId },
    (api, { membership }) => api.access.removeMembership({ params: { membershipId: membership } }),
    ({ membership }) => [`removed ${membership}`, { membershipId: membership }],
  ),
]);

const roles = Render.presenter({
  item: Access.Role,
  list: Access.RoleList,
  items: (l) => l.roles,
  headers: ["ROLE", "NAME", "HOLDERS", "REVISION", "PERMISSIONS"],
  row: (r) => [
    r.id,
    r.name,
    String(r.holders),
    r.builtIn ? "built-in" : String(r.revision),
    r.permissions.length === 0 ? "-" : Arr.join(r.permissions, ", "),
  ],
});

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

const without = (
  held: ReadonlyArray<Access.Permission>,
  removed: ReadonlyArray<Access.Permission>,
) =>
  Arr.filter(held, (each) => Arr.every(removed, (gone) => !Permissions.closed([each]).has(gone)));

const roleId = Args.argument("role", Ids.RoleId, "Role ID (rol_...)");
type Home = Ids.OrgId | typeof Access.NODE_SCOPE;

const nodeFlag = Args.boolFlag("node", "The node's own, in place of --org");
const homeFlags = { org: Args.orgFlag.pipe(Flag.optional), node: nodeFlag };

interface HomeGiven {
  readonly org: Option.Option<Ids.OrgId>;
  readonly node: boolean;
}

const maybeHome = ({ org, node }: HomeGiven): Effect.Effect<Option.Option<Home>, CliExit> =>
  Option.isSome(org) && node
    ? usage("pass --org or --node, not both")
    : Effect.succeed(node ? Option.some(Access.NODE_SCOPE) : org);

const homeOf = (given: HomeGiven) =>
  Effect.flatMap(maybeHome(given), (home) =>
    Option.match(home, { onNone: () => usage("pass --org or --node"), onSome: Effect.succeed }),
  );

const homeName = (home: Home) => (home === Access.NODE_SCOPE ? "the node" : home);

const listRoles = (api: Client.V1, home: Home) =>
  home === Access.NODE_SCOPE
    ? api.access.listNodeRoles()
    : api.access.listRoles({ params: { orgId: home } });

const roleHome = (api: Client.V1, role: Ids.RoleId, node: boolean) =>
  node ? Effect.succeed<Home>(Access.NODE_SCOPE) : Parents.orgOf(api, role);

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

const BUILT_IN: ReadonlySet<Ids.RoleId> = new Set(Arr.map(Access.BUILT_IN_ROLES, (b) => b.id));

export const role = Res.group("role", "Manage the custom roles of an organisation or of the node", [
  Command.make("list", homeFlags, (given) =>
    Effect.flatMap(homeOf(given), (home) => Calls.read((api) => listRoles(api, home), roles.list)),
  ).pipe(
    Command.withDescription(
      "List the roles an organisation, or the node (--node), can grant, built-in ones included",
    ),
  ),
  Command.make(
    "create",
    {
      ...homeFlags,
      name: Args.name("Role name"),
      permissions: permissionsFlag("permission", "A permission the role holds"),
    },
    ({ name, permissions, ...where }) =>
      Effect.flatMap(homeOf(where), (home) =>
        Calls.send((api) =>
          home === Access.NODE_SCOPE
            ? api.access.createNodeRole({ payload: { name, permissions } })
            : api.access.createRole({ params: { orgId: home }, payload: { name, permissions } }),
        ),
      ).pipe(Effect.flatMap(roles.one)),
  ).pipe(
    Command.withDescription(
      "Create a role in an organisation, or on the node (--node), holding the permissions given; with none it only sees where it is held",
    ),
  ),
  Command.make(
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
        return yield* roles.one(copy);
      }),
  ).pipe(
    Command.withDescription(
      "Copy a role, built-in ones included, to edit the copy; --org or --node says where the copy goes",
    ),
  ),
  Command.make(
    "update",
    {
      role: roleId,
      node: nodeFlag,
      name: Args.name("New role name").pipe(Flag.optional),
      add: permissionsFlag("add", "A permission to add, which you hold wherever the role is held"),
      remove: permissionsFlag(
        "remove",
        "A permission to take away, with any held that includes it",
      ),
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
          ).pipe(Effect.flatMap(roles.one)),
  ).pipe(
    Command.withDescription(
      "Rename a role, or add and take away permissions; what it holds already can stay, held by you or not",
    ),
  ),
  Res.deleteCmd(
    "delete",
    "Delete a custom role",
    { role: roleId, node: nodeFlag },
    (api, { role, node }) =>
      Effect.flatMap(roleHome(api, role, node), (home) =>
        home === Access.NODE_SCOPE
          ? api.access.deleteNodeRole({ params: { roleId: role } })
          : api.access.deleteRole({ params: { orgId: home, roleId: role } }),
      ),
    ({ role }) => [`deleted ${role}`, { roleId: role }],
  ),
]);

const invitedTo = (invite: Access.Invite) =>
  Arr.join([invite.scope, ...(invite.additionalScopes ?? [])], ", ");

const showInvites = Render.tableAnswer(
  Access.InviteList,
  ["INVITE", "ROLE", "SCOPE", "STATE", "EXPIRES"],
  (l) => l.invites,
  (i) => [i.id, Args.roleName(i.roleId), invitedTo(i), i.state, Render.when(i.expiresAt)],
);

const showCreatedInvite = Render.answer(Access.InviteCreated, (c) => [
  `invited to ${invitedTo(c.invite)} as ${Args.roleName(c.invite.roleId)} (${c.invite.id}, expires ${Render.when(c.invite.expiresAt)})`,
  `code (shown once): ${c.code}`,
]);

const showPreview = Render.fieldsAnswer(Access.InvitePreview, (p) => [
  ["organisation", Render.orDash(p.organisationName)],
  ["role", p.roleName],
  ["place", p.scope === Access.NODE_SCOPE ? "the node" : Render.orDash(p.scopeName)],
  ...Arr.map(p.additionalScopeNames ?? [], (name) => ["and", Render.orDash(name)] as const),
  ["expires", Render.when(p.expiresAt)],
]);

const code = Input.secretFlags("code", "the invite code");
const inviteId = Args.argument("invite", Ids.InviteId, "Invite ID (inv_...)");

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

export const invite = Res.group("invite", "Invite people into an organisation, or onto the node", [
  Command.make("list", homeFlags, (given) =>
    Effect.flatMap(homeOf(given), (home) =>
      Calls.read(
        (api) =>
          home === Access.NODE_SCOPE
            ? api.access.listNodeInvites()
            : api.access.listInvites({ params: { orgId: home } }),
        showInvites,
      ),
    ),
  ).pipe(Command.withDescription("List an organisation's invites, or the node's (--node)")),
  Command.make(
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
        return yield* Calls.send((api) => api.access.createInvite({ payload })).pipe(
          Effect.flatMap(showCreatedInvite),
        );
      }),
  ).pipe(
    Command.withDescription(
      "Invite someone to a role at an organisation, at one or more projects and units, or on the node itself with --node (the code is shown once)",
    ),
  ),
  Res.deleteCmd(
    "withdraw",
    "Withdraw an invite nobody has taken yet",
    { invite: inviteId },
    (api, { invite }) => api.access.withdrawInvite({ params: { inviteId: invite } }),
    ({ invite }) => [`withdrew ${invite}`, { inviteId: invite }],
  ),
  Command.make("remove", { invite: inviteId, ...homeFlags }, ({ invite, ...given }) =>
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
  ),
  Command.make("clear", homeFlags, (given) =>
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
  ),
  Command.make("preview", code, (source) =>
    Effect.flatMap(Input.requiredSecret("code", source), (secret) =>
      Calls.read(
        (api) => api.auth.previewInvite({ query: { code: Redacted.value(secret) } }),
        showPreview,
      ),
    ),
  ).pipe(Command.withDescription("Show what an invite code joins, without taking it")),
  Command.make("accept", { ...code }, (source) =>
    Effect.flatMap(Input.requiredSecret("code", source), (secret) =>
      Calls.send((api) => api.auth.acceptInvite({ payload: { code: Redacted.value(secret) } })),
    ).pipe(Effect.flatMap(showMembership)),
  ).pipe(Command.withDescription("Take an invite as the signed-in person")),
]);

const shareRow = (direction: string) => (s: Access.Share) => [
  s.id,
  direction,
  s.name,
  s.scope,
  direction === "outgoing" ? s.receivingOrganisationId : s.sourceOrganisationName,
  s.revokedAt === null ? Render.when(s.createdAt) : `revoked ${Render.when(s.revokedAt)}`,
];

export const share = Res.group(
  "share",
  "Share a server with another organisation for start ordering",
  [
    Res.readCmd(
      "list",
      "List outgoing and incoming server shares for an organisation",
      { org: Args.orgFlag },
      (api, { org }) => api.access.listShares({ params: { orgId: org } }),
      Render.answer(Access.SharesOverview, (overview) =>
        Render.table(
          ["SHARE", "DIRECTION", "SERVER", "SCOPE", "WITH", "SINCE"],
          [
            ...Arr.map(overview.outgoing, shareRow("outgoing")),
            ...Arr.map(overview.incoming, shareRow("incoming")),
          ],
        ),
      ),
    ),
    Res.sendCmd(
      "create",
      "Allow another organisation's servers to start after this server without granting read access",
      {
        unit: Args.unitFlag,
        to: Args.flag("to", Ids.OrgId, "Organisation (org_...) receiving the share"),
      },
      (api, { unit, to }) =>
        api.access.createShare({ payload: { scope: Access.unitScope(unit), receivingOrgId: to } }),
      Render.answer(Access.Share, (s) => [
        `shared ${s.name} (${s.scope}) with ${s.receivingOrganisationId} as ${s.id}`,
      ]),
    ),
    Res.deleteCmd(
      "revoke",
      "Revoke a share",
      { share: Args.argument("share", Ids.ShareId, "Share ID (shr_...)") },
      (api, { share }) => api.access.revokeShare({ params: { shareId: share } }),
      ({ share }) => [`revoked ${share}`, { shareId: share }],
    ),
  ],
);
