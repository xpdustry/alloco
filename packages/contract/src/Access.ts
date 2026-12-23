/**
 * Permission grid, role scopes, and wire schemas for `access/`.
 * The server enforces all permissions; clients only render what it returns.
 */
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { Cursor } from "./Events.ts";
import * as Ids from "./Ids.ts";
import * as BuiltInRoles from "./pure/BuiltInRoles.ts";
import { MAX_MIB, MiB } from "./pure/Bytes.ts";
import type * as IdPrefixes from "./pure/IdPrefixes.ts";
import * as Permissions from "./pure/Permissions.ts";
import { Name, Port, Revision, listingChoices } from "./Scalars.ts";

export const Permission = Schema.Literals(Permissions.PERMISSION_IDS)
  .annotate({
    identifier: "Permission",
    description:
      "One named thing a role or a token can be allowed, from the permission catalog. A permission whose reach is the node is held on the `node` scope only.",
  })
  .pipe(listingChoices);
export type Permission = typeof Permission.Type;

/** Built-in roles use fixed IDs on every node so grants can reference them without a lookup. */
export const OWNER_ROLE_ID = Ids.RoleId.make(BuiltInRoles.OWNER_ROLE_ID);
export const OPERATOR_ROLE_ID = Ids.RoleId.make(BuiltInRoles.OPERATOR_ROLE_ID);
export const VIEWER_ROLE_ID = Ids.RoleId.make(BuiltInRoles.VIEWER_ROLE_ID);
export const HOST_ROLE_ID = Ids.RoleId.make(BuiltInRoles.HOST_ROLE_ID);
export const MAINTAINER_ROLE_ID = Ids.RoleId.make(BuiltInRoles.MAINTAINER_ROLE_ID);
export const NODE_ADMIN_ROLE_ID = Ids.RoleId.make(BuiltInRoles.NODE_ADMIN_ROLE_ID);
export const NODE_OPERATOR_ROLE_ID = Ids.RoleId.make(BuiltInRoles.NODE_OPERATOR_ROLE_ID);
export const NODE_VIEWER_ROLE_ID = Ids.RoleId.make(BuiltInRoles.NODE_VIEWER_ROLE_ID);

interface BuiltInRole {
  readonly id: Ids.RoleId;
  readonly name: string;
  readonly permissions: ReadonlyArray<Permission>;
}

export const BUILT_IN_ROLES: ReadonlyArray<BuiltInRole> = BuiltInRoles.ALL_ROLES.map((role) => ({
  id: Ids.RoleId.make(role.id),
  name: role.name,
  permissions: role.permissions,
}));

/** A place inside an organisation: all a share or a recipe policy can name. */
export const TenantScope = Schema.Union([
  Schema.TemplateLiteral(["org:", Ids.OrgId]),
  Schema.TemplateLiteral(["project:", Ids.ProjectId]),
  Schema.TemplateLiteral(["unit:", Ids.UnitId]),
]).annotate({
  identifier: "TenantScope",
  description: "`org:<id>`, `project:<id>` or `unit:<id>`.",
});
export type TenantScope = typeof TenantScope.Type;

export const NODE_SCOPE = "node";

export const Scope = Schema.Union([Schema.Literal(NODE_SCOPE), ...TenantScope.members]).annotate({
  identifier: "Scope",
  description:
    "Where a role is held: `node`, `org:<id>`, `project:<id>` or `unit:<id>`. Each holds what is inside it: the node every organisation, an organisation its projects, a project its servers.",
});
export type Scope = typeof Scope.Type;

export const Actor = Schema.Union([
  Schema.TemplateLiteral(["person:", Ids.PersonId]),
  Schema.TemplateLiteral(["token:", Ids.TokenId]),
  Schema.Literal("system"),
]).annotate({
  identifier: "Actor",
  description: "Who acted: `person:<id>`, `token:<id>`, or `system` for alloco itself.",
});
export type Actor = typeof Actor.Type;

interface ScopeIds {
  readonly org: Ids.OrgId;
  readonly project: Ids.ProjectId;
  readonly unit: Ids.UnitId;
}

export type ScopeRef =
  | { readonly kind: "node" }
  | {
      readonly [K in IdPrefixes.ScopeKind]: { readonly kind: K; readonly id: ScopeIds[K] };
    }[IdPrefixes.ScopeKind];

export const orgScope = (id: Ids.OrgId): `org:${Ids.OrgId}` => `org:${id}`;
export const projectScope = (id: Ids.ProjectId): `project:${Ids.ProjectId}` => `project:${id}`;
export const unitScope = (id: Ids.UnitId): `unit:${Ids.UnitId}` => `unit:${id}`;

const isOrgId = Schema.is(Ids.OrgId);
const isProjectId = Schema.is(Ids.ProjectId);

export const parseScope = (scope: Scope): ScopeRef => {
  if (scope === NODE_SCOPE) return { kind: "node" };
  const id = Arr.join(Arr.drop(Str.split(scope, ":"), 1), ":");
  if (isOrgId(id)) return { kind: "org", id };
  if (isProjectId(id)) return { kind: "project", id };
  return { kind: "unit", id: Ids.UnitId.make(id) };
};

export const Action = Schema.Literals([
  "node.settings.update",
  "node.health.read",
  "node.operations.read",
  "node.alerts.update",
  "recipe.write",
  "org.create",
  "org.read",
  "org.update",
  "org.delete",
  "org.setBudget",
  "org.addPortRange",
  "org.releasePortRange",
  "org.setPortRanges",
  "org.setRecipePolicy",
  "org.setDomainVerification",
  "role.list",
  "role.create",
  "role.update",
  "role.delete",
  "member.list",
  "member.grant",
  "member.update",
  "member.remove",
  "invite.list",
  "invite.create",
  "invite.withdraw",
  "invite.accept",
  "session.revoke",
  "pin.update",
  "token.list",
  "token.mint",
  "token.update",
  "token.revoke",
  "share.list",
  "share.create",
  "share.revoke",
  "project.create",
  "project.update",
  "project.delete",
  "unit.create",
  "unit.custom",
  "unit.update",
  "unit.resize",
  "unit.delete",
  "unit.forward",
  "volume.create",
  "volume.read",
  "volume.update",
  "volume.setBackupPolicy",
  "volume.delete",
  "volume.restore",
  "backup.list",
  "backup.create",
  "backup.delete",
  "backup.download",
  "backupPolicy.update",
  "backupPolicy.delete",
  "build.list",
  "build.create",
  "build.cancel",
  "console.read",
  "console.write",
  "console.exec",
  "power.read",
  "power.start",
  "power.stop",
  "power.restart",
  "power.redeploy",
  "power.update",
  "power.startNew",
  "alert.update",
  "alert.updateOwn",
  "files.read",
  "files.write",
  "files.remove",
  "files.saveAndRestart",
  "config.read",
  "config.write",
  "secret.reveal",
  "secret.write",
  "network.read",
  "network.write",
  "integration.write",
  "gateway.reconcile",
  "access.read",
  "person.list",
  "person.create",
  "person.update",
  "person.resetPassword",
  "person.view",
  "person.revokeSessions",
  "system.read",
  "system.update",
  "system.builds.read",
  "system.builds.update",
  "systemBackup.create",
  "systemBackup.delete",
]).annotate({ identifier: "Action", description: "Everything a caller can be allowed to do." });
export type Action = typeof Action.Type;

export const MissingRight = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("permission"), permission: Permission, scope: Scope }),
  Schema.Struct({ kind: Schema.Literal("membership"), scope: Scope }),
  Schema.Struct({ kind: Schema.Literal("person") }),
]).annotate({
  identifier: "MissingRight",
  description:
    "A permission on a place, a membership there, or being a person rather than a token.",
});
export type MissingRight = typeof MissingRight.Type;

export const CapabilityDecision = Schema.Struct({
  status: Schema.Literals(["allow", "deny"]),
  reason: Schema.NullOr(Schema.String),
  missing: Schema.Array(MissingRight),
  extendUrl: Schema.NullOr(Schema.String).annotate({
    description:
      "Link for the owner to review and grant the `missing` permissions. Present when the owner has the permissions the token lacks.",
  }),
}).annotate({
  identifier: "CapabilityDecision",
  description: "A token is allowed only what both it and its owner hold.",
});
export type CapabilityDecision = typeof CapabilityDecision.Type;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const PersonSummary = Schema.Struct({
  id: Ids.PersonId,
  username: Schema.String,
}).annotate({ identifier: "PersonSummary" });
export type PersonSummary = typeof PersonSummary.Type;

const MiBCount = Count.check(Schema.isLessThanOrEqualTo(MAX_MIB));

export const Budget = Schema.Struct({
  cpuMillis: Schema.NullOr(Count),
  memoryMiB: Schema.NullOr(MiBCount),
  diskMiB: Schema.NullOr(MiBCount),
}).annotate({
  identifier: "Budget",
  description:
    "What an organisation's servers may hold together; set with `node.orgs`. `null` leaves that resource unlimited: only each server's and volume's own limits apply.",
});
export type Budget = typeof Budget.Type;

export const BudgetUpdate = Schema.Struct({
  ...Budget.fields,
  revision: Revision,
}).annotate({
  identifier: "BudgetUpdate",
  description:
    "Updates the budget. Returns `stale_revision` if the organisation changed since `revision`.",
});
export type BudgetUpdate = typeof BudgetUpdate.Type;

/** Resource budget in stored/enforced units: memory and disk in bytes, or `null` for unlimited. */
export interface BudgetBytes {
  readonly cpuMillis: number | null;
  readonly memoryBytes: number | null;
  readonly diskBytes: number | null;
}

const timesMiB = (mib: number | null) => (mib === null ? null : mib * MiB);
const floorMiB = (bytes: number | null) => (bytes === null ? null : Math.floor(bytes / MiB));

export const budgetToBytes = (budget: Budget): BudgetBytes => ({
  cpuMillis: budget.cpuMillis,
  memoryBytes: timesMiB(budget.memoryMiB),
  diskBytes: timesMiB(budget.diskMiB),
});

export const budgetFromBytes = (stored: BudgetBytes): Budget => ({
  cpuMillis: stored.cpuMillis,
  memoryMiB: floorMiB(stored.memoryBytes),
  diskMiB: floorMiB(stored.diskBytes),
});

/** Unbounded budget assigned by default to a node's first organisation. */
export const UNLIMITED_BUDGET: Budget = { cpuMillis: null, memoryMiB: null, diskMiB: null };

export const PortRange = Schema.Struct({
  id: Ids.PortRangeId,
  organisationId: Ids.OrgId,
  fromPort: Port,
  toPort: Port,
}).annotate({
  identifier: "PortRange",
  description: "Public ports an organisation may publish; ranges never overlap on the node.",
});
export type PortRange = typeof PortRange.Type;

export const RecipePolicy = Schema.Struct({
  recipesOnly: Schema.Boolean.annotate({
    description:
      "Restricts new servers to recipes: blocks registry images, custom processes, and Git builds (`unit.custom`, `build.create`) for everyone, whatever they hold. Existing custom servers keep running and can still be deleted.",
  }),
  allowedRecipeIds: Schema.NullOr(Schema.Array(Ids.RecipeId)).annotate({
    description:
      "Recipe IDs allowed for new servers, or `null` to allow all recipes. Deleted recipes drop out automatically. Existing servers on an excluded recipe keep running and stay editable while pinned to their revision.",
  }),
}).annotate({
  identifier: "RecipePolicy",
  description: "Controls which workloads an organisation may run; set with `node.orgs`.",
});
export type RecipePolicy = typeof RecipePolicy.Type;

/** Default policy: custom workloads and every recipe allowed. */
export const OPEN_RECIPE_POLICY: RecipePolicy = { recipesOnly: false, allowedRecipeIds: null };

export const RecipePolicyUpdate = Schema.Struct({
  ...RecipePolicy.fields,
  revision: Revision,
}).annotate({
  identifier: "RecipePolicyUpdate",
  description:
    "Replaces the recipe policy. Every listed recipe must exist. Returns `stale_revision` if the organisation changed since `revision`.",
});
export type RecipePolicyUpdate = typeof RecipePolicyUpdate.Type;

export const Organisation = Schema.Struct({
  id: Ids.OrgId,
  name: Name,
  budget: Budget,
  recipePolicy: RecipePolicy,
  portRanges: Schema.Array(PortRange),
  revision: Revision,
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({ identifier: "Organisation" });
export type Organisation = typeof Organisation.Type;

export const Role = Schema.Struct({
  id: Ids.RoleId,
  organisationId: Schema.NullOr(Ids.OrgId),
  name: Name,
  permissions: Schema.Array(Permission).annotate({
    description:
      "Every permission the role holds, each with all it includes, in catalog order. The floor permission, `status.read`, comes with any role and is never listed.",
  }),
  builtIn: Schema.Boolean,
  revision: Revision,
  holders: Count,
}).annotate({
  identifier: "Role",
  description:
    "Built-in roles cannot be edited, only duplicated. A role with no organisation that is not built in is the node's own: like any role holding a permission of the node, it is held on `node` only. `holders` counts memberships and token grants.",
});
export type Role = typeof Role.Type;

/** Who holds a membership, as whoever may list it sees them: a disabled account holds nothing. */
export const MembershipPerson = Schema.Struct({
  ...PersonSummary.fields,
  disabled: Schema.Boolean.annotate({
    description:
      "True while the account is disabled: it keeps its memberships but can do nothing with them.",
  }),
}).annotate({ identifier: "MembershipPerson" });

export const Membership = Schema.Struct({
  id: Ids.MembershipId,
  person: MembershipPerson,
  roleId: Ids.RoleId,
  scope: Scope,
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({ identifier: "Membership" });
export type Membership = typeof Membership.Type;

const LinkState = Schema.Literals(["pending", "used", "withdrawn", "expired"]);

/** With the first scope, an invite joins at most 20 places. */
const AdditionalScopes = Schema.Array(Scope).check(Schema.isMaxLength(19)).annotate({
  description:
    "The other projects and servers the invite joins, beside `scope`, with the same role; absent when there are none.",
});

export const Invite = Schema.Struct({
  id: Ids.InviteId,
  organisationId: Schema.NullOr(Ids.OrgId).annotate({
    description: "The organisation the place is in; `null` for an invite to the node itself.",
  }),
  roleId: Ids.RoleId,
  scope: Scope,
  additionalScopes: Schema.optionalKey(AdditionalScopes),
  createdBy: Ids.PersonId,
  createdAt: Schema.DateTimeUtcFromString,
  expiresAt: Schema.DateTimeUtcFromString,
  state: LinkState,
}).annotate({ identifier: "Invite" });
export type Invite = typeof Invite.Type;

export const InviteCreated = Schema.Struct({
  invite: Invite,
  code: Schema.String,
}).annotate({
  identifier: "InviteCreated",
  description: "The only response that carries the invite's code.",
});
export type InviteCreated = typeof InviteCreated.Type;

export const InvitePreview = Schema.Struct({
  organisationName: Schema.NullOr(Schema.String).annotate({
    description: "`null` for an invite to the node itself.",
  }),
  roleName: Schema.String,
  scope: Scope,
  scopeName: Schema.NullOr(Schema.String).annotate({
    description:
      "The place's human path, such as `org / project / server`; `null` for the node, or once the place is gone.",
  }),
  additionalScopes: Schema.optionalKey(AdditionalScopes),
  additionalScopeNames: Schema.NullOr(Schema.String)
    .pipe(Schema.Array, Schema.optionalKey)
    .annotate({
      description: "The human path of each of `additionalScopes`, in the same order.",
    }),
  expiresAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "InvitePreview",
  description: "What the holder of an invite link is about to join.",
});
export type InvitePreview = typeof InvitePreview.Type;

export const TokenRoleGrant = Schema.Struct({
  scope: Scope,
  roleId: Ids.RoleId,
}).annotate({ identifier: "TokenRoleGrant", description: "A role on a place." });
export type TokenRoleGrant = typeof TokenRoleGrant.Type;

const NODE_ONLY: ReadonlySet<string> = Permissions.NODE_ONLY;

export const TokenPermissionGrant = Schema.Struct({ scope: Scope, permission: Permission })
  .check(
    Schema.makeFilter((grant) =>
      NODE_ONLY.has(grant.permission) && grant.scope !== NODE_SCOPE
        ? { path: ["scope"], issue: "a permission of the node is granted on the node scope only" }
        : undefined,
    ),
  )
  .annotate({
    identifier: "TokenPermissionGrant",
    description:
      "One permission on a place, with no role: what a grant-extension link adds. A permission whose reach is the node is granted on the `node` scope only.",
  });
export type TokenPermissionGrant = typeof TokenPermissionGrant.Type;

export const TokenGrant = Schema.Union([TokenRoleGrant, TokenPermissionGrant]).annotate({
  identifier: "TokenGrant",
  description:
    "A token holds one role per place, and any permissions on that place beside it. Whatever it is granted, it is allowed only what its owner holds too.",
});
export type TokenGrant = typeof TokenGrant.Type;

export const AgentToken = Schema.Struct({
  id: Ids.TokenId,
  name: Name,
  ownerId: Ids.PersonId,
  grants: Schema.Array(TokenGrant),
  followsOwner: Schema.Boolean.annotate({
    description:
      "If true, the token inherits its owner's current permissions until it expires or is revoked. It has no separate grants. Actions that require a signed-in person remain unavailable.",
  }),
  createdAt: Schema.DateTimeUtcFromString,
  lastUsedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  expiresAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  revokedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({ identifier: "AgentToken" });
export type AgentToken = typeof AgentToken.Type;

export const AgentTokenCreated = Schema.Struct({
  token: AgentToken,
  secret: Schema.String,
}).annotate({
  identifier: "AgentTokenCreated",
  description: "The only response that carries the token's secret.",
});
export type AgentTokenCreated = typeof AgentTokenCreated.Type;

/** Resource IDs bound by an authorization decision. */
export const Targets = Schema.Struct({
  org: Schema.optionalKey(Ids.OrgId),
  project: Schema.optionalKey(Ids.ProjectId),
  unit: Schema.optionalKey(Ids.UnitId),
  volume: Schema.optionalKey(Ids.VolumeId),
  scope: Schema.optionalKey(Scope),
  origin: Schema.optionalKey(Scope),
  role: Schema.optionalKey(Ids.RoleId),
  permissions: Schema.optionalKey(Schema.Array(Permission)).annotate({
    description: "With `role.update`: what the role would hold.",
  }),
  grants: Schema.Array(TokenGrant).pipe(Schema.optionalKey),
  resource: Schema.optionalKey(Ids.AnyId),
}).annotate({ identifier: "Targets" });
export type Targets = typeof Targets.Type;

export const Check = Schema.Struct({ action: Action, targets: Targets }).annotate({
  identifier: "Check",
  description: "One action on its targets.",
});
export type Check = typeof Check.Type;

/** Sharing is scoped to a single unit, never a project or organisation. */
const SharedScope = Schema.TemplateLiteral(["unit:", Ids.UnitId]).annotate({
  identifier: "SharedScope",
  description: "`unit:<id>`: the server shared.",
});

export const Share = Schema.Struct({
  id: Ids.ShareId,
  sourceOrganisationId: Ids.OrgId,
  sourceOrganisationName: Name,
  scope: SharedScope,
  name: Name,
  receivingOrganisationId: Ids.OrgId,
  createdAt: Schema.DateTimeUtcFromString,
  revokedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({
  identifier: "Share",
  description:
    "Lets the receiving organisation's servers start after the shared server, and nothing more: no read of it, its state or its configuration. Both sides see it by name.",
});
export type Share = typeof Share.Type;

export const CheckRequest = Schema.Struct({
  checks: Schema.Array(Check),
}).annotate({ identifier: "CheckRequest" });
export type CheckRequest = typeof CheckRequest.Type;

export const CheckResult = Schema.Struct({
  cursor: Cursor,
  decisions: Schema.Array(CapabilityDecision),
}).annotate({
  identifier: "CheckResult",
  description: "One decision per check, in order, as of `cursor`; nothing ran.",
});
export type CheckResult = typeof CheckResult.Type;

const Secret = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024));
export const Password = Schema.String.check(
  Schema.isMinLength(12),
  Schema.isMaxLength(1024),
).annotate({ identifier: "Password", description: "Write-only: stored as an Argon2id hash." });
export const Username = Schema.Trimmed.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]{1,31}$/u),
).annotate({ identifier: "Username" });

export const Bootstrap = Schema.Struct({
  token: Secret,
  username: Username,
  password: Password,
  organisationName: Name,
  budget: Budget,
}).annotate({
  identifier: "Bootstrap",
  description: "Spends the node's one-use bootstrap code on its admin and first organisation.",
});

export const Bootstrapped = Schema.Struct({
  person: PersonSummary,
  organisationId: Ids.OrgId,
}).annotate({ identifier: "Bootstrapped" });

/** User-entered login name before case and whitespace normalization. */
const LoginName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));

export const Login = Schema.Struct({ username: LoginName, password: Secret }).annotate({
  identifier: "Login",
});

export const SignedIn = Schema.Struct({
  person: PersonSummary,
  sessionId: Ids.SessionId,
  expiresAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "SignedIn",
  description: "The session secret travels only in the `HttpOnly` cookie.",
});

export const Viewing = Schema.Struct({
  by: PersonSummary.annotate({ description: "Whose session it is." }),
  until: Schema.DateTimeUtcFromString.annotate({
    description: "When the session is its own person's again, unless they end the view sooner.",
  }),
}).annotate({ identifier: "Viewing" });

export const Me = Schema.Struct({
  cursor: Cursor,
  person: PersonSummary,
  sessionId: Schema.NullOr(Ids.SessionId),
  tokenId: Schema.NullOr(Ids.TokenId),
  followsOwner: Schema.Boolean.annotate({
    description:
      "True if the token inherits its owner's current permissions. False for a session or a token with explicit grants.",
  }),
  node: Schema.Array(Permission).annotate({
    description:
      "The permissions the credential holds on the `node` scope, and so everywhere, in catalog order: a token's within its owner's.",
  }),
  viewing: Schema.NullOr(Viewing)
    .annotate({
      description:
        "Set while this session sees the node as `person`, read-only. `null` otherwise. Older nodes omit this field.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
}).annotate({
  identifier: "Me",
  description:
    "Who the credential belongs to: a session or an agent token of this person. While `viewing`, the person it sees the node as.",
});

export const OrganisationCreate = Schema.Struct({ name: Name, budget: Budget }).annotate({
  identifier: "OrganisationCreate",
});

export const OrganisationUpdate = Schema.Struct({
  name: Name,
  revision: Revision,
}).annotate({ identifier: "OrganisationUpdate" });

export const PortRangeCreate = Schema.Struct({ fromPort: Port, toPort: Port }).annotate({
  identifier: "PortRangeCreate",
});

export const PortRangesSet = Schema.Struct({
  ranges: Schema.Array(PortRangeCreate),
  revision: Revision,
}).annotate({
  identifier: "PortRangesSet",
  description:
    "Replaces all port ranges for the organisation. Unchanged ranges retain their IDs. Every published port must remain within a range. Returns `stale_revision` if the organisation or its ranges changed since `revision`.",
});
export type PortRangesSet = typeof PortRangesSet.Type;

export const OrganisationList = Schema.Struct({
  cursor: Cursor,
  organisations: Schema.Array(Organisation),
}).annotate({ identifier: "OrganisationList" });

export const OrganisationSnapshot = Schema.Struct({
  cursor: Cursor,
  organisation: Organisation,
}).annotate({ identifier: "OrganisationSnapshot" });

const RolePermissions = Schema.Array(Permission).annotate({
  description:
    "What the role holds. Each permission brings what it includes; the floor permission, `status.read`, comes with any role. A role of an organisation holds no permission of the node.",
});

export const RoleInput = Schema.Struct({ name: Name, permissions: RolePermissions }).annotate({
  identifier: "RoleInput",
});

export const RoleDuplicate = Schema.Struct({ name: Name }).annotate({
  identifier: "RoleDuplicate",
});

export const RoleUpdate = Schema.Struct({
  name: Name,
  permissions: RolePermissions,
  revision: Revision,
}).annotate({ identifier: "RoleUpdate" });

export const RoleList = Schema.Struct({ cursor: Cursor, roles: Schema.Array(Role) }).annotate({
  identifier: "RoleList",
});

export const MembershipGrant = Schema.Struct({
  personId: Ids.PersonId,
  scope: Scope,
  roleId: Ids.RoleId,
}).annotate({ identifier: "MembershipGrant" });

export const MembershipUpdate = Schema.Struct({
  scope: Schema.optionalKey(Scope),
  roleId: Schema.optionalKey(Ids.RoleId),
}).annotate({ identifier: "MembershipUpdate" });

/** A role as a list of members names it: enough to say what each of them holds. */
export const MembershipRole = Schema.Struct({
  id: Ids.RoleId,
  name: Name,
  permissions: Role.fields.permissions,
  builtIn: Schema.Boolean,
}).annotate({ identifier: "MembershipRole" });
export type MembershipRole = typeof MembershipRole.Type;

/** A place as a list of members names it: where it sits, and what it and what holds it are called. */
export const MembershipPlace = Schema.Struct({
  scope: Scope,
  kind: Schema.Literals(["node", "org", "project", "unit"]),
  orgId: Schema.NullOr(Ids.OrgId).annotate({
    description: "The organisation it is or is in; `null` for the node and a place that is gone.",
  }),
  projectId: Schema.NullOr(Ids.ProjectId).annotate({
    description: "The project it is or is in; `null` above a project and for a place that is gone.",
  }),
  path: Schema.NullOr(Schema.Array(Schema.String)).annotate({
    description:
      "Names from the organisation in, ending with its own: `[org]`, `[org, project]` or `[org, project, server]`. Empty for the node; `null` for a place that is gone.",
  }),
}).annotate({ identifier: "MembershipPlace" });
export type MembershipPlace = typeof MembershipPlace.Type;

export const MembershipList = Schema.Struct({
  cursor: Cursor,
  memberships: Schema.Array(Membership),
  roles: Schema.Array(MembershipRole).annotate({
    description:
      "Every role the listed memberships hold, and no other: whoever may list a place's members may know what their roles give.",
  }),
  places: Schema.Array(MembershipPlace).annotate({
    description:
      "Every place the listed memberships are on, and no other: each is the place listed, holds it, or is inside it.",
  }),
}).annotate({ identifier: "MembershipList" });

export const InviteCreate = Schema.Struct({
  scope: Scope,
  additionalScopes: Schema.optionalKey(AdditionalScopes),
  roleId: Ids.RoleId,
})
  .check(
    Schema.makeFilter(({ additionalScopes = [], scope }) => {
      if (additionalScopes.length === 0) return undefined;
      const scopes = [scope, ...additionalScopes];
      if (Arr.some(scopes, (held) => held === NODE_SCOPE || Str.startsWith("org:")(held))) {
        return {
          path: ["additionalScopes"],
          issue: "an invite to several places names projects and servers only",
        };
      }
      return Arr.dedupe(scopes).length < scopes.length
        ? { path: ["additionalScopes"], issue: "each place is named once" }
        : undefined;
    }),
  )
  .annotate({
    identifier: "InviteCreate",
    description:
      "On `node` the role is one of the node's: a built-in one or the node's own. Whoever creates the invite must hold every right the role carries, on every place it joins, when it is created and still when it is taken. `additionalScopes` takes distinct projects and servers of one organisation, `scope` being one too; the node and a whole organisation are invited to alone. Taking the invite joins every place or none.",
  });

export const InviteList = Schema.Struct({
  cursor: Cursor,
  invites: Schema.Array(Invite),
}).annotate({ identifier: "InviteList" });

export const InviteCode = Schema.Struct({ code: Secret }).annotate({ identifier: "InviteCode" });

export const InviteSignUp = Schema.Struct({
  code: Secret,
  username: Username,
  password: Password,
}).annotate({
  identifier: "InviteSignUp",
  description: "Takes an invite with a new account made on the spot.",
});

export const TokenMint = Schema.Struct({
  name: Name,
  grants: Schema.Array(TokenGrant),
  followsOwner: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Set at creation only. If true, the token inherits its owner's permissions on each request. Send an empty `grants` list. Actions that require a signed-in person remain unavailable.",
  }),
  expiresAt: Schema.NullOr(Schema.DateTimeUtcFromString).annotate({
    description:
      "Required. Use a future date, or `null` for a token that works until it is revoked.",
  }),
})
  .check(
    Schema.makeFilter((mint) =>
      mint.followsOwner === true && mint.grants.length > 0
        ? { path: ["grants"], issue: "a token that follows its owner holds no grants of its own" }
        : undefined,
    ),
  )
  .annotate({ identifier: "TokenMint" });
export type TokenMint = typeof TokenMint.Type;

export const TokenUpdate = Schema.Struct({
  name: Schema.optionalKey(Name),
  grants: Schema.optionalKey(Schema.Array(TokenGrant)),
  expiresAt: Schema.optionalKey(
    Schema.NullOr(Schema.DateTimeUtcFromString).annotate({
      description:
        "A new expiry: a future date, or `null` for a token that works until it is revoked. Only an active token can be extended.",
    }),
  ),
})
  .check(
    Schema.makeFilter((update) =>
      update.name === undefined && update.grants === undefined && update.expiresAt === undefined
        ? { path: ["name"], issue: "give a new name, new grants, a new expiry, or several" }
        : undefined,
    ),
  )
  .annotate({
    identifier: "TokenUpdate",
    description:
      "Rename an active token, replace its grants or change when it expires. Each grant added must be within the owner's permissions; those it already holds can stay, and give nothing its owner no longer holds. Tokens that follow their owner cannot be given grants.",
  });
export type TokenUpdate = typeof TokenUpdate.Type;

export const Session = Schema.Struct({
  id: Ids.SessionId,
  current: Schema.Boolean,
  createdAt: Schema.DateTimeUtcFromString,
  lastSeenAt: Schema.DateTimeUtcFromString,
  expiresAt: Schema.DateTimeUtcFromString,
  userAgent: Schema.NullOr(Schema.String).annotate({
    description: "The `User-Agent` the session signed in with, trimmed and bounded.",
  }),
  ip: Schema.NullOr(Schema.String).annotate({
    description: "The client address the session signed in from.",
  }),
}).annotate({
  identifier: "Session",
  description: "One place the caller is signed in. `current` is the session making this request.",
});
export type Session = typeof Session.Type;

export const SessionList = Schema.Struct({
  cursor: Cursor,
  sessions: Schema.Array(Session),
}).annotate({ identifier: "SessionList", description: "Active sessions, newest first." });

export const TokenList = Schema.Struct({
  cursor: Cursor,
  tokens: Schema.Array(AgentToken),
}).annotate({ identifier: "TokenList" });

export const SharesOverview = Schema.Struct({
  cursor: Cursor,
  outgoing: Schema.Array(Share),
  incoming: Schema.Array(Share),
}).annotate({
  identifier: "SharesOverview",
  description: "What an organisation shares, and what is shared with it.",
});

export const ShareCreate = Schema.Struct({
  scope: SharedScope,
  receivingOrgId: Ids.OrgId,
}).annotate({
  identifier: "ShareCreate",
  description: "Needs `shares.manage` on the server shared and on the receiving organisation.",
});
export type ShareCreate = typeof ShareCreate.Type;
