import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import * as BuiltInRoles from "./BuiltInRoles.ts";
import { Cursor, cursorList, cursorSnapshot } from "./Events.ts";
import type { IdPrefixes } from "./Ids.ts";
import * as Ids from "./Ids.ts";
import * as Permissions from "./Permissions.ts";
import { Bytes, FilePath, Name, Port, Revision, listingChoices } from "./Scalars.ts";

const { MAX_MIB, MiB } = Bytes;

export const Permission = Schema.Literals(Permissions.PERMISSION_IDS)
  .annotate({
    identifier: "Permission",
    description:
      "Named permission from the catalog. Node-scoped permissions can only be granted on the `node` scope.",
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

export const TenantScope = Schema.Union([
  Schema.TemplateLiteral(["org:", Ids.OrgId]),
  Schema.TemplateLiteral(["project:", Ids.ProjectId]),
  Schema.TemplateLiteral(["unit:", Ids.UnitId]),
]).annotate({
  identifier: "TenantScope",
  description: "`org:<id>`, `project:<id>`, or `unit:<id>`.",
});
export type TenantScope = typeof TenantScope.Type;

export const NODE_SCOPE = "node";

export const Scope = Schema.Union([Schema.Literal(NODE_SCOPE), ...TenantScope.members]).annotate({
  identifier: "Scope",
  description:
    "Authorization scope: `node`, `org:<id>`, `project:<id>`, or `unit:<id>`. Each scope includes its children (`node` includes all organisations, an organisation includes its projects, and a project includes its servers).",
});
export type Scope = typeof Scope.Type;

export const Actor = Schema.Union([
  Schema.TemplateLiteral(["person:", Ids.PersonId]),
  Schema.TemplateLiteral(["token:", Ids.TokenId]),
  Schema.Literal("system"),
]).annotate({
  identifier: "Actor",
  description: "Actor that performed an action: `person:<id>`, `token:<id>`, or `system`.",
});
export type Actor = typeof Actor.Type;

type ScopeIds = {
  readonly [K in IdPrefixes.ScopeKind]: Ids.Id<(typeof IdPrefixes.SCOPE_PREFIXES)[K]>;
};

type ScopeOf<K extends IdPrefixes.ScopeKind> = `${K}:${ScopeIds[K]}`;

export type ScopeRef =
  | { readonly kind: "node" }
  | {
      readonly [K in IdPrefixes.ScopeKind]: { readonly kind: K; readonly id: ScopeIds[K] };
    }[IdPrefixes.ScopeKind];

export type OrgScope = ScopeOf<"org">;
export type ProjectScope = ScopeOf<"project">;
export type UnitScope = ScopeOf<"unit">;

export const orgScope = (id: Ids.OrgId): OrgScope => `org:${id}`;
export const projectScope = (id: Ids.ProjectId): ProjectScope => `project:${id}`;
export const unitScope = (id: Ids.UnitId): UnitScope => `unit:${id}`;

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
  "invite.remove",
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
  "masterKey.manage",
]).annotate({ identifier: "Action", description: "Action checked by authorization rules." });
export type Action = typeof Action.Type;

export const MissingRight = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("permission"), permission: Permission, scope: Scope }),
  Schema.Struct({ kind: Schema.Literal("membership"), scope: Scope }),
  Schema.Struct({ kind: Schema.Literal("person") }),
]).annotate({
  identifier: "MissingRight",
  description:
    "Required permission on a scope, required membership on a scope, or requirement to authenticate as a signed-in person rather than a token.",
});
export type MissingRight = typeof MissingRight.Type;

export const CapabilityDecision = Schema.Struct({
  status: Schema.Literals(["allow", "deny"]),
  reason: Schema.NullOr(Schema.String),
  missing: Schema.Array(MissingRight),
  extendUrl: Schema.NullOr(Schema.String).annotate({
    description:
      "Link for the token owner to review and grant the `missing` permissions. Present when the owner has the permissions the token lacks.",
  }),
}).annotate({
  identifier: "CapabilityDecision",
  description:
    "Authorization check result. A token can only perform actions permitted for both the token and its owner.",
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
    "Combined resource limits for an organisation's servers and volumes. Requires `node.orgs` to edit. `null` leaves that resource unlimited so only individual server and volume limits apply.",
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
      "Restricts new servers to recipes. Blocks registry images, custom processes, and Git builds (`unit.custom`, `build.create`) for all callers. Existing custom servers keep running and can still be deleted.",
  }),
  allowedRecipeIds: Schema.NullOr(Schema.Array(Ids.RecipeId)).annotate({
    description:
      "Recipe IDs allowed for new servers, or `null` to allow all recipes. Deleted recipes drop out automatically. Existing servers on an excluded recipe keep running and stay editable while pinned to their revision.",
  }),
}).annotate({
  identifier: "RecipePolicy",
  description: "Controls which workloads an organisation may run. Requires `node.orgs` to edit.",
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
      "Expanded permissions granted by this role in catalog order. The base `status.read` permission is implicit on every role and is not listed.",
  }),
  builtIn: Schema.Boolean,
  revision: Revision,
  holders: Count,
}).annotate({
  identifier: "Role",
  description:
    "Built-in roles are read-only and can only be duplicated. Custom roles with `organisationId: null` are node roles and can only be assigned on the `node` scope. `holders` counts memberships and token grants referencing this role.",
});
export type Role = typeof Role.Type;

export const MembershipPerson = Schema.Struct({
  ...PersonSummary.fields,
  disabled: Schema.Boolean.annotate({
    description:
      "True when the account is disabled. Disabled accounts retain their memberships in records but cannot sign in or perform actions.",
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

const AdditionalScopes = Schema.Array(Scope).check(Schema.isMaxLength(19)).annotate({
  description:
    "Additional project or unit scopes granted with the same role alongside `scope`, up to 20 total scopes. Omitted when empty.",
});

export const Invite = Schema.Struct({
  id: Ids.InviteId,
  organisationId: Schema.NullOr(Ids.OrgId).annotate({
    description: "Organisation that owns the target scope, or `null` for a node invite.",
  }),
  roleId: Ids.RoleId,
  scope: Scope,
  additionalScopes: Schema.optionalKey(AdditionalScopes),
  createdBy: Ids.PersonId,
  createdAt: Schema.DateTimeUtcFromString,
  expiresAt: Schema.DateTimeUtcFromString,
  state: LinkState,
  usedBy: Schema.NullOr(Ids.PersonId).annotate({
    description: "Person who accepted the invite, or `null` when nobody has.",
  }),
}).annotate({ identifier: "Invite" });
export type Invite = typeof Invite.Type;

export const InviteCreated = Schema.Struct({
  invite: Invite,
  code: Schema.String,
}).annotate({
  identifier: "InviteCreated",
  description: "Created invite and its one-time redemption code. The code is never returned again.",
});
export type InviteCreated = typeof InviteCreated.Type;

export const InvitePreview = Schema.Struct({
  organisationName: Schema.NullOr(Schema.String).annotate({
    description: "`null` for a node invite.",
  }),
  roleName: Schema.String,
  scope: Scope,
  scopeName: Schema.NullOr(Schema.String).annotate({
    description:
      "Human-readable scope path such as `org / project / server`, or `null` for `node` or a deleted resource.",
  }),
  additionalScopes: Schema.optionalKey(AdditionalScopes),
  additionalScopeNames: Schema.NullOr(Schema.String)
    .pipe(Schema.Array, Schema.optionalKey)
    .annotate({
      description: "Human-readable paths corresponding to `additionalScopes`, in the same order.",
    }),
  expiresAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "InvitePreview",
  description: "Summary of the role and scopes an invite grants before redemption.",
});
export type InvitePreview = typeof InvitePreview.Type;

export const TokenRoleGrant = Schema.Struct({
  scope: Scope,
  roleId: Ids.RoleId,
}).annotate({ identifier: "TokenRoleGrant", description: "Role grant on a scope." });
export type TokenRoleGrant = typeof TokenRoleGrant.Type;

const NODE_ONLY: ReadonlySet<string> = Permissions.NODE_ONLY;

export const TokenPermissionGrant = Schema.Struct({ scope: Scope, permission: Permission })
  .check(
    Schema.makeFilter((grant) =>
      NODE_ONLY.has(grant.permission) && grant.scope !== NODE_SCOPE
        ? { path: ["scope"], issue: "node permissions can only be granted on the node scope" }
        : undefined,
    ),
  )
  .annotate({
    identifier: "TokenPermissionGrant",
    description:
      "Direct permission grant on a scope without assigning a role, such as one added via an extension link. Node-scoped permissions can only be granted on `node`.",
  });
export type TokenPermissionGrant = typeof TokenPermissionGrant.Type;

export const TokenGrant = Schema.Union([TokenRoleGrant, TokenPermissionGrant]).annotate({
  identifier: "TokenGrant",
  description:
    "Role or permission grant on a scope. At most one role applies per scope (when two role grants target the same scope, the last one wins). A token can only use permissions that both the token and its owner have.",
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
  description: "Created token and its secret value. The secret is never returned again.",
});
export type AgentTokenCreated = typeof AgentTokenCreated.Type;

export const Targets = Schema.Struct({
  org: Schema.optionalKey(Ids.OrgId),
  project: Schema.optionalKey(Ids.ProjectId),
  unit: Schema.optionalKey(Ids.UnitId),
  volume: Schema.optionalKey(Ids.VolumeId),
  scope: Schema.optionalKey(Scope),
  origin: Schema.optionalKey(Scope),
  role: Schema.optionalKey(Ids.RoleId),
  permissions: Schema.optionalKey(Schema.Array(Permission)).annotate({
    description: "Proposed permission set when checking `role.update`.",
  }),
  grants: Schema.Array(TokenGrant).pipe(Schema.optionalKey),
  resource: Schema.optionalKey(Ids.AnyId),
}).annotate({ identifier: "Targets" });
export type Targets = typeof Targets.Type;

export const Check = Schema.Struct({ action: Action, targets: Targets }).annotate({
  identifier: "Check",
  description: "Single authorization check pairing an action with its target resources.",
});
export type Check = typeof Check.Type;

const SharedScope = Schema.TemplateLiteral(["unit:", Ids.UnitId]).annotate({
  identifier: "SharedScope",
  description: "`unit:<id>` identifying the shared server.",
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
    "Allows servers in the receiving organisation to declare start-order dependencies on the shared server. Grants no access to the shared server's state, logs, or configuration.",
});
export type Share = typeof Share.Type;

export const CheckRequest = Schema.Struct({
  checks: Schema.Array(Check),
}).annotate({ identifier: "CheckRequest" });
export type CheckRequest = typeof CheckRequest.Type;

export const CheckResult = cursorList(
  "CheckResult",
  "decisions",
  CapabilityDecision,
  "Authorization decisions in request order as of `cursor`. No actions are executed.",
);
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
  description:
    "Consumes the one-time bootstrap token to create the initial node admin and organisation.",
});

export const Bootstrapped = Schema.Struct({
  person: PersonSummary,
  organisationId: Ids.OrgId,
}).annotate({ identifier: "Bootstrapped" });

const LoginName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));

export const Login = Schema.Struct({
  username: LoginName,
  password: Secret,
  remember: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "If `false`, the session ends after 12 hours and its cookie is a browser-session cookie. If `true` or omitted, the session lasts 30 days.",
  }),
}).annotate({
  identifier: "Login",
});

export const SignedIn = Schema.Struct({
  person: PersonSummary,
  sessionId: Ids.SessionId,
  expiresAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "SignedIn",
  description: "Session metadata. The session token is set only in an `HttpOnly` cookie.",
});

export const Viewing = Schema.Struct({
  by: PersonSummary.annotate({ description: "Admin who owns the underlying session." }),
  until: Schema.DateTimeUtcFromString.annotate({
    description:
      "Timestamp when read-only impersonation ends automatically if not stopped earlier.",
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
      "Effective permissions on the `node` scope in catalog order. For tokens, intersected with the owner's permissions.",
  }),
  viewing: Schema.NullOr(Viewing)
    .annotate({
      description:
        "Present while this session is viewing the node read-only as `person`. `null` otherwise.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
}).annotate({
  identifier: "Me",
  description:
    "Authenticated caller details for the current session or agent token. While `viewing` is set, `person` is the impersonated user.",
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

export const OrganisationList = cursorList("OrganisationList", "organisations", Organisation);

export const OrganisationSnapshot = cursorSnapshot(
  "OrganisationSnapshot",
  "organisation",
  Organisation,
);

const RolePermissions = Schema.Array(Permission).annotate({
  description:
    "Permissions granted by the role, automatically expanded with any implied permissions. The base `status.read` permission is always included. Organisation roles cannot include node permissions.",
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

export const RoleList = cursorList("RoleList", "roles", Role);

export const MembershipGrant = Schema.Struct({
  personId: Ids.PersonId,
  scope: Scope,
  roleId: Ids.RoleId,
}).annotate({ identifier: "MembershipGrant" });

export const MembershipUpdate = Schema.Struct({
  scope: Schema.optionalKey(Scope),
  roleId: Schema.optionalKey(Ids.RoleId),
}).annotate({ identifier: "MembershipUpdate" });

export const MembershipRole = Schema.Struct({
  id: Ids.RoleId,
  name: Name,
  permissions: Role.fields.permissions,
  builtIn: Schema.Boolean,
}).annotate({ identifier: "MembershipRole" });
export type MembershipRole = typeof MembershipRole.Type;

export const MembershipPlace = Schema.Struct({
  scope: Scope,
  kind: Schema.Literals(["node", "org", "project", "unit"]),
  orgId: Schema.NullOr(Ids.OrgId).annotate({
    description: "Owning organisation ID, or `null` for `node` or a deleted resource.",
  }),
  projectId: Schema.NullOr(Ids.ProjectId).annotate({
    description: "Owning project ID, or `null` for `node`, organisations, or a deleted resource.",
  }),
  path: Schema.NullOr(Schema.Array(Schema.String)).annotate({
    description:
      "Display names from organisation to target: `[org]`, `[org, project]`, or `[org, project, server]`. Empty for `node`; `null` for a deleted resource.",
  }),
}).annotate({ identifier: "MembershipPlace" });
export type MembershipPlace = typeof MembershipPlace.Type;

export const MembershipList = Schema.Struct({
  cursor: Cursor,
  memberships: Schema.Array(Membership),
  roles: Schema.Array(MembershipRole).annotate({
    description: "Role definitions referenced by the returned memberships.",
  }),
  places: Schema.Array(MembershipPlace).annotate({
    description: "Scope metadata for each scope referenced by the returned memberships.",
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
          issue: "a multi-scope invite can only include projects and servers",
        };
      }
      return Arr.dedupe(scopes).length < scopes.length
        ? { path: ["additionalScopes"], issue: "each scope can only be listed once" }
        : undefined;
    }),
  )
  .annotate({
    identifier: "InviteCreate",
    description:
      "Creates an invite for a role on one or more scopes. On `node`, the role must be a built-in role or a custom node role. The creator must have every permission granted by the role on every listed scope at both creation and redemption time. `additionalScopes` only accepts distinct project and unit scopes within the same organisation as `scope`. Redeeming the invite grants all listed scopes atomically.",
  });

export const InviteList = cursorList("InviteList", "invites", Invite);

export const InvitesCleared = Schema.Struct({
  removed: Schema.Int.annotate({ description: "Number of finished invites removed." }),
}).annotate({
  identifier: "InvitesCleared",
  description: "Result of removing every used, withdrawn and expired invite. Pending invites stay.",
});
export type InvitesCleared = typeof InvitesCleared.Type;

export const InviteCode = Schema.Struct({ code: Secret }).annotate({ identifier: "InviteCode" });

export const InviteSignUp = Schema.Struct({
  code: Secret,
  username: Username,
  password: Password,
}).annotate({
  identifier: "InviteSignUp",
  description: "Creates a new user account and redeems the invite in one request.",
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
      "Required. Use a future timestamp, or `null` for a token that stays valid until revoked.",
  }),
})
  .check(
    Schema.makeFilter((mint) =>
      mint.followsOwner === true && mint.grants.length > 0
        ? { path: ["grants"], issue: "a token that follows its owner cannot have its own grants" }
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
        "New expiry timestamp, or `null` for no expiry. Only active tokens can be updated.",
    }),
  ),
})
  .check(
    Schema.makeFilter((update) =>
      update.name === undefined && update.grants === undefined && update.expiresAt === undefined
        ? {
            path: ["name"],
            issue: "provide a new name, grants, expiry, or any combination of them",
          }
        : undefined,
    ),
  )
  .annotate({
    identifier: "TokenUpdate",
    description:
      "Renames an active token, replaces its grants, or updates its expiry. Newly added grants must be permitted for the owner. Existing grants are kept even if the owner lost those permissions, but they cannot be used without owner permission. Tokens with `followsOwner: true` cannot be assigned explicit grants.",
  });
export type TokenUpdate = typeof TokenUpdate.Type;

export const Session = Schema.Struct({
  id: Ids.SessionId,
  current: Schema.Boolean,
  createdAt: Schema.DateTimeUtcFromString,
  lastSeenAt: Schema.DateTimeUtcFromString,
  expiresAt: Schema.DateTimeUtcFromString,
  userAgent: Schema.NullOr(Schema.String).annotate({
    description: "Trimmed `User-Agent` header recorded at sign-in.",
  }),
  ip: Schema.NullOr(Schema.String).annotate({
    description: "Client IP address recorded at sign-in.",
  }),
}).annotate({
  identifier: "Session",
  description: "Active sign-in session. `current` is true for the session making this request.",
});
export type Session = typeof Session.Type;

export const SessionList = cursorList(
  "SessionList",
  "sessions",
  Session,
  "Active sessions, newest first.",
);

export const TokenList = cursorList("TokenList", "tokens", AgentToken);

export const SharesOverview = Schema.Struct({
  cursor: Cursor,
  outgoing: Schema.Array(Share),
  incoming: Schema.Array(Share),
}).annotate({
  identifier: "SharesOverview",
  description: "Outgoing and incoming server shares for an organisation.",
});

export const ShareCreate = Schema.Struct({
  scope: SharedScope,
  receivingOrgId: Ids.OrgId,
}).annotate({
  identifier: "ShareCreate",
  description: "Requires `shares.manage` on both the shared server and the receiving organisation.",
});
export type ShareCreate = typeof ShareCreate.Type;

const PinnedFile = Schema.Struct({ unitId: Ids.UnitId, path: FilePath }).annotate({
  identifier: "PinnedFile",
});

const Pinned = Schema.Struct({
  projects: Schema.Array(Ids.ProjectId),
  files: Schema.Array(PinnedFile),
}).annotate({ identifier: "Pinned" });

const PinList = Schema.Struct({
  cursor: Cursor,
  ...Pinned.fields,
}).annotate({
  identifier: "PinList",
  description: "Caller's pinned projects and server files, in pinned order.",
});

const PinUpdate = Schema.Struct({
  pin: Schema.Union([Schema.Struct({ projectId: Ids.ProjectId }), PinnedFile]),
  pinned: Schema.Boolean.annotate({ description: "Set to `true` to pin or `false` to unpin." }),
}).annotate({ identifier: "PinUpdate" });

export namespace Pins {
  export type PinList = typeof PinList.Type;
  export type PinUpdate = typeof PinUpdate.Type;
}

export const Pins = { PinnedFile, Pinned, PinList, PinUpdate };
