import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Struct from "effect/Struct";

import * as Actions from "./Actions.ts";
import * as BuiltInRoles from "./BuiltInRoles.ts";
import { MAX_MIB, MiB } from "./Bytes.ts";
import { Cursor } from "./Events.ts";
import type * as IdPrefixes from "./IdPrefixes.ts";
import * as Ids from "./Ids.ts";
import * as Permissions from "./Permissions.ts";
import { Name, Port, Revision, listingChoices } from "./Scalars.ts";

export const Permission = Schema.Literals(Permissions.PERMISSION_IDS)
  .annotate({
    identifier: "Permission",
    description: "Node-scoped permissions can only be granted on `node`.",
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
  description: "`node`, `org:<id>`, `project:<id>`, or `unit:<id>`. Includes child scopes.",
});
export type Scope = typeof Scope.Type;

export const Actor = Schema.Union([
  Schema.TemplateLiteral(["person:", Ids.PersonId]),
  Schema.TemplateLiteral(["token:", Ids.TokenId]),
  Schema.Literal("system"),
]).annotate({
  identifier: "Actor",
  description: "`person:<id>`, `token:<id>`, or `system`.",
});
export type Actor = typeof Actor.Type;

type ScopeIds = {
  readonly [K in IdPrefixes.ScopeKind]: Ids.Id<(typeof IdPrefixes.SCOPE_PREFIXES)[K]>;
};

type ScopeOf<K extends IdPrefixes.ScopeKind> = `${K}:${ScopeIds[K]}`;

type ScopeRef =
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

export const Action = Schema.Literals(Struct.keys(Actions.ACTIONS)).annotate({
  identifier: "Action",
});
export type Action = typeof Action.Type;

export const MissingRight = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("permission"), permission: Permission, scope: Scope }),
  Schema.Struct({ kind: Schema.Literal("membership"), scope: Scope }),
  Schema.Struct({ kind: Schema.Literal("person") }),
]).annotate({
  identifier: "MissingRight",
  description: "Missing permission, membership, or signed-in person requirement.",
});
export type MissingRight = typeof MissingRight.Type;

export const CapabilityDecision = Schema.Struct({
  status: Schema.Literals(["allow", "deny"]),
  reason: Schema.NullOr(Schema.String),
  missing: Schema.Array(MissingRight),
  extendUrl: Schema.NullOr(Schema.String).annotate({
    description:
      "Link for the token owner to grant `missing` permissions, when the owner has them.",
  }),
}).annotate({
  identifier: "CapabilityDecision",
  description: "Tokens require permission on both the token and its owner.",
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
    "Combined organisation limits (millicores, MiB). Needs `node.orgs` to edit. `null` is unlimited.",
});
export type Budget = typeof Budget.Type;

export const BudgetUpdate = Schema.Struct({
  ...Budget.fields,
  revision: Revision,
}).annotate({
  identifier: "BudgetUpdate",
});
export type BudgetUpdate = typeof BudgetUpdate.Type;

/** Resource budget in stored/enforced units: memory and disk in bytes, or `null` for unlimited. */
interface BudgetBytes {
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
  description: "Public ports an organisation may publish; non-overlapping on the node.",
});
export type PortRange = typeof PortRange.Type;

export const RecipePolicy = Schema.Struct({
  recipesOnly: Schema.Boolean.annotate({
    description:
      "Restricts new servers to recipes (blocks custom images and Git builds). Existing custom servers keep running.",
  }),
  allowedRecipeIds: Schema.NullOr(Schema.Array(Ids.RecipeId)).annotate({
    description:
      "Allowed recipe IDs for new servers, or `null` for all. Existing servers keep running.",
  }),
}).annotate({
  identifier: "RecipePolicy",
  description: "Needs `node.orgs` to edit.",
});
export type RecipePolicy = typeof RecipePolicy.Type;

/** Default policy: custom workloads and every recipe allowed. */
export const OPEN_RECIPE_POLICY: RecipePolicy = { recipesOnly: false, allowedRecipeIds: null };

export const RecipePolicyUpdate = Schema.Struct({
  ...RecipePolicy.fields,
  revision: Revision,
}).annotate({
  identifier: "RecipePolicyUpdate",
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
    description: "Expanded permissions in catalog order (`status.read` is implicit).",
  }),
  builtIn: Schema.Boolean,
  revision: Revision,
  holders: Count,
}).annotate({
  identifier: "Role",
  description:
    "Built-in roles are read-only. `organisationId: null` means a node role (only assignable on `node`).",
});
export type Role = typeof Role.Type;

const MembershipPerson = Schema.Struct({
  ...PersonSummary.fields,
  disabled: Schema.Boolean.annotate({
    description: "Disabled accounts keep memberships but cannot sign in or act.",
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
    "Extra project or unit scopes with the same role (up to 20 total). Omitted if empty.",
});

export const Invite = Schema.Struct({
  id: Ids.InviteId,
  organisationId: Schema.NullOr(Ids.OrgId).annotate({
    description: "`null` for a node invite.",
  }),
  roleId: Ids.RoleId,
  scope: Scope,
  additionalScopes: Schema.optionalKey(AdditionalScopes),
  createdBy: Ids.PersonId,
  createdAt: Schema.DateTimeUtcFromString,
  expiresAt: Schema.DateTimeUtcFromString,
  state: LinkState,
  usedBy: Schema.NullOr(Ids.PersonId).annotate({
    description: "`null` if unused.",
  }),
}).annotate({ identifier: "Invite" });
export type Invite = typeof Invite.Type;

export const InviteCreated = Schema.Struct({
  invite: Invite,
  code: Schema.String,
}).annotate({
  identifier: "InviteCreated",
  description: "One-time `code` is never returned again.",
});
export type InviteCreated = typeof InviteCreated.Type;

export const InvitePreview = Schema.Struct({
  organisationName: Schema.NullOr(Schema.String).annotate({
    description: "`null` for a node invite.",
  }),
  roleName: Schema.String,
  scope: Scope,
  scopeName: Schema.NullOr(Schema.String).annotate({
    description: "Scope path, or `null` for `node` or a deleted resource.",
  }),
  additionalScopes: Schema.optionalKey(AdditionalScopes),
  additionalScopeNames: Schema.NullOr(Schema.String)
    .pipe(Schema.Array, Schema.optionalKey)
    .annotate({
      description: "Paths for `additionalScopes` in order.",
    }),
  expiresAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "InvitePreview",
});
export type InvitePreview = typeof InvitePreview.Type;

export const TokenRoleGrant = Schema.Struct({
  scope: Scope,
  roleId: Ids.RoleId,
}).annotate({ identifier: "TokenRoleGrant" });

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
    description: "Direct permission grant. Node permissions require scope `node`.",
  });
export type TokenPermissionGrant = typeof TokenPermissionGrant.Type;

export const TokenGrant = Schema.Union([TokenRoleGrant, TokenPermissionGrant]).annotate({
  identifier: "TokenGrant",
  description:
    "Role or permission grant. Last role grant per scope wins. Tokens need both token and owner permission.",
});
export type TokenGrant = typeof TokenGrant.Type;

export const AgentToken = Schema.Struct({
  id: Ids.TokenId,
  name: Name,
  ownerId: Ids.PersonId,
  grants: Schema.Array(TokenGrant),
  followsOwner: Schema.Boolean.annotate({
    description:
      "If true, inherits owner's permissions with no separate grants. Person-only actions stay unavailable.",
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
  description: "`secret` is never returned again.",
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
    description: "Proposed permissions when checking `role.update`.",
  }),
  grants: Schema.Array(TokenGrant).pipe(Schema.optionalKey),
  resource: Schema.optionalKey(Ids.AnyId),
}).annotate({ identifier: "Targets" });
export type Targets = typeof Targets.Type;

export const Check = Schema.Struct({ action: Action, targets: Targets }).annotate({
  identifier: "Check",
});
export type Check = typeof Check.Type;

const SharedScope = Schema.TemplateLiteral(["unit:", Ids.UnitId]).annotate({
  identifier: "SharedScope",
  description: "`unit:<id>` of the shared server.",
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
    "Allows receiving org servers to depend on this server's start order. Grants no other access.",
});
export type Share = typeof Share.Type;

export const CheckRequest = Schema.Struct({
  checks: Schema.Array(Check),
}).annotate({ identifier: "CheckRequest" });

export const CheckResult = Schema.Struct({
  cursor: Cursor,
  decisions: Schema.Array(CapabilityDecision),
}).annotate({
  identifier: "CheckResult",
  description: "Decisions in request order. Executes nothing.",
});
export type CheckResult = typeof CheckResult.Type;

const Secret = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024));
export const Password = Schema.String.check(
  Schema.isMinLength(12),
  Schema.isMaxLength(1024),
).annotate({ identifier: "Password", description: "Write-only (Argon2id hash)." });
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
  description: "Consumes the one-time bootstrap token to create the initial admin and org.",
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
    description: "`false` for a 12h browser-session cookie; `true` or omitted for 30 days.",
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
  description: "Session token is set only in an `HttpOnly` cookie.",
});

export const Viewing = Schema.Struct({
  by: PersonSummary.annotate({ description: "Admin owning the session." }),
  until: Schema.DateTimeUtcFromString.annotate({
    description: "When read-only impersonation ends automatically.",
  }),
}).annotate({ identifier: "Viewing" });

export const Me = Schema.Struct({
  cursor: Cursor,
  person: PersonSummary,
  sessionId: Schema.NullOr(Ids.SessionId),
  tokenId: Schema.NullOr(Ids.TokenId),
  followsOwner: Schema.Boolean.annotate({
    description: "True if the token inherits its owner's permissions.",
  }),
  node: Schema.Array(Permission).annotate({
    description: "Effective `node` permissions (intersected with owner for tokens).",
  }),
  viewing: Schema.NullOr(Viewing)
    .annotate({
      description: "Present while viewing read-only as `person`, else `null`.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
}).annotate({
  identifier: "Me",
  description: "While `viewing` is set, `person` is the impersonated user.",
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
  description: "Replaces all org port ranges. Published ports must stay within a range.",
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
    "Expanded with implied permissions (`status.read` is always included). Org roles cannot include node permissions.",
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

/** Where roles are kept: an organisation, or the node. */
export const RoleHome = Schema.Union([Ids.OrgId, Schema.Literal(NODE_SCOPE)]).annotate({
  identifier: "RoleHome",
});

export const HomeRoleList = Schema.Struct({
  cursor: Cursor,
  homes: Schema.Array(Schema.Struct({ home: RoleHome, roles: RoleList.fields.roles })),
}).annotate({ identifier: "HomeRoleList" });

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
    description: "`null` for `node` or deleted resource.",
  }),
  projectId: Schema.NullOr(Ids.ProjectId).annotate({
    description: "`null` for `node`, orgs, or deleted resource.",
  }),
  path: Schema.NullOr(Schema.Array(Schema.String)).annotate({
    description: "Display names from org to target; empty for `node`, `null` if deleted.",
  }),
}).annotate({ identifier: "MembershipPlace" });
export type MembershipPlace = typeof MembershipPlace.Type;

export const MembershipList = Schema.Struct({
  cursor: Cursor,
  memberships: Schema.Array(Membership),
  roles: Schema.Array(MembershipRole),
  places: Schema.Array(MembershipPlace),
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
      "Node invites require a built-in or node role. Creator must hold all granted permissions at creation and redemption. `additionalScopes` takes distinct project and unit scopes in the same org.",
  });

export const InviteList = Schema.Struct({
  cursor: Cursor,
  invites: Schema.Array(Invite),
}).annotate({ identifier: "InviteList" });

export const InvitesCleared = Schema.Struct({
  removed: Schema.Int,
}).annotate({
  identifier: "InvitesCleared",
  description: "Removes used, withdrawn and expired invites; pending invites stay.",
});
export type InvitesCleared = typeof InvitesCleared.Type;

export const InviteCode = Schema.Struct({ code: Secret }).annotate({ identifier: "InviteCode" });

export const InviteSignUp = Schema.Struct({
  code: Secret,
  username: Username,
  password: Password,
}).annotate({
  identifier: "InviteSignUp",
  description: "Creates an account and redeems the invite atomically.",
});

export const TokenMint = Schema.Struct({
  name: Name,
  grants: Schema.Array(TokenGrant),
  followsOwner: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Creation-only. Inherits owner's permissions; send empty `grants`. Person-only actions stay unavailable.",
  }),
  expiresAt: Schema.NullOr(Schema.DateTimeUtcFromString).annotate({
    description: "Future timestamp, or `null` until revoked.",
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
      description: "New expiry, or `null` for none.",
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
      "Updates an active token. New grants must be permitted for the owner. `followsOwner` tokens cannot take explicit grants.",
  });
export type TokenUpdate = typeof TokenUpdate.Type;

export const Session = Schema.Struct({
  id: Ids.SessionId,
  current: Schema.Boolean,
  createdAt: Schema.DateTimeUtcFromString,
  lastSeenAt: Schema.DateTimeUtcFromString,
  expiresAt: Schema.DateTimeUtcFromString,
  userAgent: Schema.NullOr(Schema.String),
  ip: Schema.NullOr(Schema.String),
}).annotate({
  identifier: "Session",
  description: "`current` is true for the calling session.",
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
});

export const ShareCreate = Schema.Struct({
  scope: SharedScope,
  receivingOrgId: Ids.OrgId,
}).annotate({
  identifier: "ShareCreate",
  description: "Requires `shares.manage` on both the server and receiving org.",
});
export type ShareCreate = typeof ShareCreate.Type;
