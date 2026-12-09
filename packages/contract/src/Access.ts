/**
 * Permission grid, role scopes, and wire schemas for `access/`.
 * The server enforces all permissions; clients only render what it returns.
 */
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { Cursor } from "./Events.ts";
import * as Ids from "./Ids.ts";
import { MAX_MIB, MiB } from "./pure/Bytes.ts";
import type * as IdPrefixes from "./pure/IdPrefixes.ts";
import { Name, Port, Revision } from "./Scalars.ts";

export const Category = Schema.Literals([
  "console",
  "power",
  "data",
  "config",
  "network",
  "access",
]).annotate({ identifier: "Category" });
export type Category = typeof Category.Type;

export const Level = Schema.Literals(["none", "read", "write", "full"]).annotate({
  identifier: "Level",
  description: "Each level includes the ones below it.",
});
export type Level = typeof Level.Type;

export const Levels = Schema.Struct({
  console: Level,
  power: Level,
  data: Level,
  config: Level,
  network: Level,
  access: Level,
}).annotate({ identifier: "Levels", description: "One level per category: what a role gives." });
export type Levels = typeof Levels.Type;

/** Built-in roles use fixed IDs on every node so grants can reference them without a lookup. */
export const OWNER_ROLE_ID = Ids.RoleId.make("rol_00000000000000000000000001");
export const OPERATOR_ROLE_ID = Ids.RoleId.make("rol_00000000000000000000000002");
export const VIEWER_ROLE_ID = Ids.RoleId.make("rol_00000000000000000000000003");
export const HOST_ROLE_ID = Ids.RoleId.make("rol_00000000000000000000000004");

interface BuiltInRole {
  readonly id: Ids.RoleId;
  readonly name: string;
  readonly levels: Levels;
}

export const BUILT_IN_ROLES: ReadonlyArray<BuiltInRole> = [
  {
    id: OWNER_ROLE_ID,
    name: "Owner",
    levels: {
      console: "write",
      power: "write",
      data: "full",
      config: "full",
      network: "write",
      access: "write",
    },
  },
  {
    id: HOST_ROLE_ID,
    name: "Host",
    levels: {
      console: "write",
      power: "write",
      data: "full",
      config: "write",
      network: "write",
      access: "read",
    },
  },
  {
    id: OPERATOR_ROLE_ID,
    name: "Operator",
    levels: {
      console: "write",
      power: "write",
      data: "write",
      config: "read",
      network: "read",
      access: "read",
    },
  },
  {
    id: VIEWER_ROLE_ID,
    name: "Viewer",
    levels: {
      console: "read",
      power: "read",
      data: "read",
      config: "read",
      network: "read",
      access: "read",
    },
  },
];

export const Scope = Schema.Union([
  Schema.TemplateLiteral(["org:", Ids.OrgId]),
  Schema.TemplateLiteral(["project:", Ids.ProjectId]),
  Schema.TemplateLiteral(["unit:", Ids.UnitId]),
]).annotate({
  identifier: "Scope",
  description: "Where a role is held: `org:<id>`, `project:<id>` or `unit:<id>`.",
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

export type ScopeRef = {
  readonly [K in IdPrefixes.ScopeKind]: { readonly kind: K; readonly id: ScopeIds[K] };
}[IdPrefixes.ScopeKind];

export const orgScope = (id: Ids.OrgId): Scope => `org:${id}`;
export const projectScope = (id: Ids.ProjectId): Scope => `project:${id}`;
export const unitScope = (id: Ids.UnitId): `unit:${Ids.UnitId}` => `unit:${id}`;

const isOrgId = Schema.is(Ids.OrgId);
const isProjectId = Schema.is(Ids.ProjectId);

export const parseScope = (scope: Scope): ScopeRef => {
  const id = Arr.join(Arr.drop(Str.split(scope, ":"), 1), ":");
  if (isOrgId(id)) return { kind: "org", id };
  if (isProjectId(id)) return { kind: "project", id };
  return { kind: "unit", id: Ids.UnitId.make(id) };
};

export const Action = Schema.Literals([
  "node.settings.update",
  "node.health.read",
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
  "token.list",
  "token.mint",
  "token.update",
  "token.revoke",
  "request.list",
  "request.decide",
  "share.list",
  "share.create",
  "share.revoke",
  "project.create",
  "project.update",
  "project.delete",
  "unit.create",
  "unit.custom",
  "unit.update",
  "unit.delete",
  "volume.create",
  "volume.update",
  "volume.setBackupPolicy",
  "volume.delete",
  "volume.restore",
  "backup.list",
  "backup.create",
  "backup.delete",
  "backup.download",
  "build.list",
  "build.create",
  "build.cancel",
  "console.read",
  "console.write",
  "power.read",
  "power.start",
  "power.stop",
  "power.restart",
  "power.redeploy",
  "power.update",
  "power.startNew",
  "files.read",
  "files.write",
  "files.saveAndRestart",
  "config.read",
  "config.write",
  "secret.reveal",
  "network.read",
  "network.write",
  "access.read",
  "person.list",
  "person.create",
  "person.update",
  "person.resetPassword",
  "person.revokeSessions",
  "system.read",
  "system.update",
  "systemBackup.create",
  "systemBackup.delete",
]).annotate({ identifier: "Action", description: "Everything a caller can be allowed to do." });
export type Action = typeof Action.Type;

export const MissingRight = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("level"),
    category: Category,
    level: Level,
    scope: Scope,
  }),
  Schema.Struct({ kind: Schema.Literal("membership"), scope: Scope }),
  Schema.Struct({ kind: Schema.Literal("nodeAdmin") }),
  Schema.Struct({ kind: Schema.Literal("person") }),
]).annotate({
  identifier: "MissingRight",
  description:
    "A level on a place, a membership there, the node admin switch, or being a person rather than a token.",
});
export type MissingRight = typeof MissingRight.Type;

export const CapabilityDecision = Schema.Struct({
  status: Schema.Literals(["allow", "ask", "deny"]),
  reason: Schema.NullOr(Schema.String),
  missing: Schema.Array(MissingRight),
}).annotate({
  identifier: "CapabilityDecision",
  description:
    "`ask`: a token is beyond its own grants but within its owner's, so the call files an approval request.",
});
export type CapabilityDecision = typeof CapabilityDecision.Type;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const PersonSummary = Schema.Struct({
  id: Ids.PersonId,
  username: Schema.String,
  nodeAdmin: Schema.Boolean,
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
    "What an organisation's servers may hold together; set by the node admin. `null` leaves that resource unlimited: only each server's and volume's own limits apply.",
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
      "Restricts new servers to recipes: blocks registry images, custom processes, and Git builds (`unit.custom`, `build.create`) for everyone, node admins included. Existing custom servers keep running and can still be deleted.",
  }),
  allowedRecipeIds: Schema.NullOr(Schema.Array(Ids.RecipeId)).annotate({
    description:
      "Recipe IDs allowed for new servers, or `null` to allow all recipes. Deleted recipes drop out automatically. Existing servers on an excluded recipe keep running and stay editable while pinned to their revision.",
  }),
}).annotate({
  identifier: "RecipePolicy",
  description: "Node-admin policy controlling which workloads an organisation may run.",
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
  levels: Levels,
  builtIn: Schema.Boolean,
  revision: Revision,
  holders: Count,
}).annotate({
  identifier: "Role",
  description:
    "Built-in roles belong to no organisation and cannot be edited, only duplicated. `holders` counts memberships and token grants.",
});
export type Role = typeof Role.Type;

export const Membership = Schema.Struct({
  id: Ids.MembershipId,
  person: PersonSummary,
  roleId: Ids.RoleId,
  scope: Scope,
  createdAt: Schema.DateTimeUtcFromString,
}).annotate({ identifier: "Membership" });
export type Membership = typeof Membership.Type;

const LinkState = Schema.Literals(["pending", "used", "withdrawn", "expired"]);

export const Invite = Schema.Struct({
  id: Ids.InviteId,
  organisationId: Ids.OrgId,
  roleId: Ids.RoleId,
  scope: Scope,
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
  organisationName: Schema.String,
  roleName: Schema.String,
  scope: Scope,
  scopeName: Schema.NullOr(Schema.String).annotate({
    description:
      "The place's human path, such as `org / project / server`; `null` once it is gone.",
  }),
  expiresAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "InvitePreview",
  description: "What the holder of an invite link is about to join.",
});
export type InvitePreview = typeof InvitePreview.Type;

export const TokenGrant = Schema.Struct({
  scope: Scope,
  roleId: Ids.RoleId,
}).annotate({ identifier: "TokenGrant" });
export type TokenGrant = typeof TokenGrant.Type;

export const AgentToken = Schema.Struct({
  id: Ids.TokenId,
  name: Name,
  ownerId: Ids.PersonId,
  grants: Schema.Array(TokenGrant),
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

/** Resource IDs bound by an authorization decision, approval request, or allowance. */
export const Targets = Schema.Struct({
  org: Schema.optionalKey(Ids.OrgId),
  project: Schema.optionalKey(Ids.ProjectId),
  unit: Schema.optionalKey(Ids.UnitId),
  volume: Schema.optionalKey(Ids.VolumeId),
  scope: Schema.optionalKey(Scope),
  origin: Schema.optionalKey(Scope),
  role: Schema.optionalKey(Ids.RoleId),
  levels: Schema.optionalKey(Levels),
  grants: Schema.Array(TokenGrant).pipe(Schema.optionalKey),
  resource: Schema.optionalKey(Ids.AnyId),
}).annotate({ identifier: "Targets" });
export type Targets = typeof Targets.Type;

export const Check = Schema.Struct({ action: Action, targets: Targets }).annotate({
  identifier: "Check",
  description: "One action on its targets, as a decision, a request or an allowance binds it.",
});
export type Check = typeof Check.Type;

export const Constraints = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]),
).annotate({
  identifier: "Constraints",
  description:
    "The arguments a request pins, such as the file paths it writes: an allowance covers later calls with these same values only.",
});

export const ApprovalRequest = Schema.Struct({
  id: Ids.RequestId,
  tokenId: Ids.TokenId,
  tokenName: Schema.String,
  action: Action,
  targets: Targets,
  reason: Schema.NullOr(Schema.String),
  state: Schema.Literals(["asked", "allowed", "rejected", "expired"]),
  allowedFor: Schema.NullOr(Schema.Literals(["once", "session"])),
  additionalChecks: Schema.Array(Check),
  constraints: Constraints,
  createdAt: Schema.DateTimeUtcFromString,
  expiresAt: Schema.DateTimeUtcFromString,
  decidedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({
  identifier: "ApprovalRequest",
  description: "A token asked its owner for something beyond its grants; nothing ran.",
});
export type ApprovalRequest = typeof ApprovalRequest.Type;

export const RequestDecision = Schema.Literals(["allow_once", "allow_session", "reject"]).annotate({
  identifier: "RequestDecision",
});
export type RequestDecision = typeof RequestDecision.Type;

export const SessionAllowance = Schema.Struct({
  id: Ids.AllowanceId,
  requestId: Ids.RequestId,
  tokenId: Ids.TokenId,
  action: Action,
  targets: Targets,
  additionalChecks: Schema.Array(Check),
  constraints: Constraints,
  createdAt: Schema.DateTimeUtcFromString,
  expiresAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "SessionAllowance",
  description:
    "One hour of the same action, targets, constraints and additional checks for one token; any rights or token change ends it.",
});
export type SessionAllowance = typeof SessionAllowance.Type;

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

export const Me = Schema.Struct({
  cursor: Cursor,
  person: PersonSummary,
  sessionId: Schema.NullOr(Ids.SessionId),
  tokenId: Schema.NullOr(Ids.TokenId),
}).annotate({
  identifier: "Me",
  description: "Who the credential belongs to: a session or an agent token of this person.",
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

export const RoleInput = Schema.Struct({ name: Name, levels: Levels }).annotate({
  identifier: "RoleInput",
});

export const RoleDuplicate = Schema.Struct({ name: Name }).annotate({
  identifier: "RoleDuplicate",
});

export const RoleUpdate = Schema.Struct({
  name: Name,
  levels: Levels,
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

export const MembershipList = Schema.Struct({
  cursor: Cursor,
  memberships: Schema.Array(Membership),
}).annotate({ identifier: "MembershipList" });

export const InviteCreate = Schema.Struct({ scope: Scope, roleId: Ids.RoleId }).annotate({
  identifier: "InviteCreate",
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
  expiresAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
}).annotate({ identifier: "TokenMint" });

export const TokenUpdate = Schema.Struct({
  name: Schema.optionalKey(Name),
  grants: Schema.optionalKey(TokenMint.fields.grants),
})
  .check(
    Schema.makeFilter((update) =>
      update.name === undefined && update.grants === undefined
        ? { path: ["name"], issue: "give a new name, new grants, or both" }
        : undefined,
    ),
  )
  .annotate({
    identifier: "TokenUpdate",
    description:
      "Renames a live token or replaces all its grants; new grants never exceed what its owner holds.",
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

export const RequestList = Schema.Struct({
  cursor: Cursor,
  requests: Schema.Array(ApprovalRequest),
}).annotate({ identifier: "RequestList" });

export const AllowanceList = Schema.Struct({
  cursor: Cursor,
  allowances: Schema.Array(SessionAllowance),
}).annotate({ identifier: "AllowanceList" });

export const DecisionInput = Schema.Struct({ decision: RequestDecision }).annotate({
  identifier: "DecisionInput",
});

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
  description: "Needs Access write on the server shared and on the receiving organisation.",
});
export type ShareCreate = typeof ShareCreate.Type;
