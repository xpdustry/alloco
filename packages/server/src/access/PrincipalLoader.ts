import { Access, Ids, Permissions } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import { Unauthenticated } from "./AccessErrors.ts";
import * as PermissionRules from "./PermissionRules.ts";
import { NODE, type Place } from "./ResolvedScopes.ts";

/** Credential identifier presented by a request; standing and grants are always loaded fresh. */
export type Principal =
  | { readonly kind: "session"; readonly id: Ids.SessionId }
  | { readonly kind: "token"; readonly id: Ids.TokenId };

export type Actor =
  | {
      readonly kind: "person";
      readonly personId: Ids.PersonId;
      readonly sessionId: Ids.SessionId;
    }
  | { readonly kind: "token"; readonly tokenId: Ids.TokenId; readonly personId: Ids.PersonId }
  | { readonly kind: "system"; readonly reason: string };

export type Caller = Exclude<Actor, { readonly kind: "system" }>;
export type System = Extract<Actor, { readonly kind: "system" }>;

export const actorKey = (actor: Actor): Access.Actor => {
  if (actor.kind === "system") return "system";
  return actor.kind === "person" ? `person:${actor.personId}` : `token:${actor.tokenId}`;
};

/** Seeing the node as someone else, read-only: `Loaded.actor` and its rights are theirs. */
export interface Viewing {
  /** Whose session it is. */
  readonly by: Ids.PersonId;
  readonly until: number;
}

export interface Loaded {
  readonly actor: Caller;
  readonly subject: PermissionRules.Subject;
  /** When the credential, or the view it has open, ends by the clock alone; `null` for never. */
  readonly expiresAt: number | null;
  /** `null` for a caller who is themselves. A viewing caller changes nothing: the authorizer refuses it. */
  readonly viewing: Viewing | null;
}

/** The permissions a stored role holds: what a role row carries in place of its name. */
export const PERMISSION_COLUMNS = {
  permissions_json: Schema.fromJsonString(Schema.Array(Access.Permission)),
};

/**
 * What a stored role holds, each permission with all it includes: stored roles are closed as they
 * are written, and closing them again on the way in keeps them so if a permission later comes to
 * include another.
 */
export const permissionsOf = (row: Schema.Struct<typeof PERMISSION_COLUMNS>["Type"]) =>
  Permissions.closed(row.permissions_json);

const SqliteBoolean = Schema.Literals([0, 1]);

const HolderRow = Schema.Struct({
  person_id: Ids.PersonId,
  secret_hash: Schema.String,
  expires_at: Schema.NullOr(Schema.Int),
  /** A token that holds what its owner holds, read with them; always `0` for a session. */
  follows_owner: SqliteBoolean,
  /** The person a session sees the node as; always `null` for a token. */
  viewing_person_id: Schema.NullOr(Ids.PersonId),
  viewing_until: Schema.NullOr(Schema.Int),
});
const GrantRow = Schema.Struct({ scope: Access.Scope, ...PERMISSION_COLUMNS });
const PlaceRow = Schema.Struct({
  scope: Schema.String,
  org: Schema.NullOr(Ids.OrgId),
  project: Schema.NullOr(Ids.ProjectId),
  unit: Schema.NullOr(Ids.UnitId),
});
const PermissionGrantRow = Schema.Struct({ scope: Access.Scope, permission: Access.Permission });
const TokenGrantRow = Schema.Struct({
  scope: Access.Scope,
  role_id: Schema.NullOr(Ids.RoleId),
  permission: Schema.NullOr(Access.Permission),
});
const RoleRow = Schema.Struct({
  id: Ids.RoleId,
  organisation_id: Schema.NullOr(Ids.OrgId),
  ...PERMISSION_COLUMNS,
});
const ScopeRow = Schema.Struct({ scope: Access.Scope });
const InviteScopesRow = Schema.Struct({
  scope: Access.Scope,
  role_id: Ids.RoleId,
  additional_scopes_json: Schema.fromJsonString(Schema.Array(Access.Scope)),
});
const encodeScopes = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

const placeOf = (row: typeof PlaceRow.Type): Place | undefined => {
  if (row.org === null) return undefined;
  if (row.project === null) return { kind: "org", org: row.org };
  return row.unit === null
    ? { kind: "project", org: row.org, project: row.project }
    : { kind: "unit", org: row.org, project: row.project, unit: row.unit };
};

export const resolvePlaces = Effect.fn("PrincipalLoader.resolvePlaces")(function* (
  scopes: ReadonlyArray<string>,
) {
  const found = new Map<string, Place>();
  if (Arr.contains(scopes, Access.NODE_SCOPE)) found.set(Access.NODE_SCOPE, NODE);
  const inside = Arr.filter(Arr.dedupe(scopes), (scope) => scope !== Access.NODE_SCOPE);
  if (inside.length === 0) return found;
  const sql = yield* ReadSql;
  const wanted = yield* Effect.orDie(encodeScopes(inside));
  const rows = yield* sql`
    SELECT wanted.value AS scope,
      coalesce(o.id, po.id, uo.id) AS org,
      CASE WHEN po.id IS NOT NULL THEN p.id WHEN uo.id IS NOT NULL THEN up.id ELSE NULL END AS project,
      CASE WHEN uo.id IS NOT NULL THEN u.id ELSE NULL END AS unit
    FROM json_each(${wanted}) AS wanted
    LEFT JOIN organisation o
      ON wanted.value GLOB 'org:org_*' AND o.id = substr(wanted.value, 5) AND o.deleted_at IS NULL
    LEFT JOIN project p
      ON wanted.value GLOB 'project:prj_*' AND p.id = substr(wanted.value, 9) AND p.deleted_at IS NULL
    LEFT JOIN organisation po ON po.id = p.organisation_id AND po.deleted_at IS NULL
    LEFT JOIN unit u
      ON wanted.value GLOB 'unit:unt_*' AND u.id = substr(wanted.value, 6) AND u.deleted_at IS NULL
    LEFT JOIN project up ON up.id = u.project_id AND up.deleted_at IS NULL
    LEFT JOIN organisation uo ON uo.id = up.organisation_id AND uo.deleted_at IS NULL
  `.pipe(Rows.all(PlaceRow));
  for (const row of rows) {
    const place = placeOf(row);
    if (place !== undefined) found.set(row.scope, place);
  }
  return found;
});

const grantsOf = Effect.fn("PrincipalLoader.grantsOf")(function* (
  holder: { readonly table: "membership" | "token_grant"; readonly column: string },
  id: string,
) {
  const sql = yield* ReadSql;
  const roles = yield* sql`
    SELECT held.scope, r.permissions_json
    FROM ${sql(holder.table)} AS held
    JOIN role r ON r.id = held.role_id AND r.deleted_at IS NULL
    WHERE held.${sql(holder.column)} = ${id}
  `.pipe(Rows.all(GrantRow));
  const granted =
    holder.table === "membership"
      ? []
      : yield* sql`
          SELECT scope, permission FROM token_grant
          WHERE token_id = ${id} AND permission IS NOT NULL
        `.pipe(Rows.all(PermissionGrantRow));
  // A token's permissions on one place are one grant there, each with all it includes.
  const held = [
    ...Arr.map(roles, (row) => ({ scope: row.scope, permissions: permissionsOf(row) })),
    ...Arr.map(Arr.dedupe(Arr.map(granted, (row) => row.scope)), (scope) => ({
      scope,
      permissions: Permissions.closed(
        Arr.filterMap(granted, (row) =>
          row.scope === scope ? Result.succeed(row.permission) : Result.failVoid,
        ),
      ),
    })),
  ];
  const places = yield* resolvePlaces(Arr.map(held, (grant) => grant.scope));
  return Arr.flatMap(held, (grant): ReadonlyArray<PermissionRules.Grant> => {
    const place = places.get(grant.scope);
    return place === undefined ? [] : [{ place, permissions: grant.permissions }];
  });
});

const MEMBERSHIPS = { table: "membership", column: "person_id" } as const;
const TOKEN_GRANTS = { table: "token_grant", column: "token_id" } as const;

const sessionHolder = (sql: Query, id: Ids.SessionId, now: number) => sql`
  SELECT s.person_id, s.secret_hash, s.expires_at, 0 AS follows_owner, s.viewing_person_id,
    s.viewing_until
  FROM session s
  JOIN person p ON p.id = s.person_id AND p.deactivated_at IS NULL AND p.disabled_at IS NULL
  WHERE s.id = ${id} AND s.revoked_at IS NULL AND s.expires_at > ${now}
`;

const tokenHolder = (sql: Query, id: Ids.TokenId, now: number) => sql`
  SELECT t.person_id, t.secret_hash, t.expires_at, t.follows_owner, NULL AS viewing_person_id,
    NULL AS viewing_until
  FROM token t
  JOIN person p ON p.id = t.person_id AND p.deactivated_at IS NULL AND p.disabled_at IS NULL
  WHERE t.id = ${id} AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > ${now})
`;

/** Returns the active credential row if it is unrevoked, unexpired, and its person is active. */
export const standing = (principal: Principal, now: number) =>
  ReadSql.use((sql) =>
    principal.kind === "session"
      ? sessionHolder(sql, principal.id, now)
      : tokenHolder(sql, principal.id, now),
  ).pipe(Rows.oneOption(HolderRow), Effect.map(Option.getOrUndefined));

/** What an active person holds; `undefined` for one who is gone or disabled. */
export const loadPerson = Effect.fn("PrincipalLoader.loadPerson")(function* (
  personId: Ids.PersonId,
) {
  const sql = yield* ReadSql;
  const active = yield* sql`
    SELECT count(*) AS count FROM person
    WHERE id = ${personId} AND deactivated_at IS NULL AND disabled_at IS NULL
  `.pipe(Rows.count);
  if (active === 0) return undefined;
  const holder: PermissionRules.Holder = { grants: yield* grantsOf(MEMBERSHIPS, personId) };
  return holder;
});

/**
 * The view a session has open, while it may: before its hour is up, of a person still active,
 * whom its own person still covers whole. Past any of these the session is its own again.
 */
const openView = Effect.fn("PrincipalLoader.openView")(function* (
  row: typeof HolderRow.Type,
  own: PermissionRules.Holder,
  now: number,
) {
  if (row.viewing_person_id === null || row.viewing_until === null || row.viewing_until <= now) {
    return undefined;
  }
  const holder = yield* loadPerson(row.viewing_person_id);
  if (holder === undefined) return undefined;
  const { status } = PermissionRules.decide({ kind: "person", holder: own }, "person.view", {
    letIn: holder.grants,
  });
  return status === "allow"
    ? { personId: row.viewing_person_id, until: row.viewing_until, holder }
    : undefined;
});

export const loadSubject = Effect.fn("PrincipalLoader.loadSubject")(function* (
  principal: Principal,
  now: number,
) {
  const row = yield* standing(principal, now);
  if (row === undefined) {
    return yield* Unauthenticated.make({});
  }
  const person: PermissionRules.Holder = { grants: yield* grantsOf(MEMBERSHIPS, row.person_id) };
  if (principal.kind === "session") {
    const view = yield* openView(row, person, now);
    const loaded: Loaded = {
      actor: {
        kind: "person",
        personId: view?.personId ?? row.person_id,
        sessionId: principal.id,
      },
      subject: { kind: "person", holder: view?.holder ?? person },
      expiresAt:
        view === undefined ? row.expires_at : Math.min(view.until, row.expires_at ?? view.until),
      viewing: view === undefined ? null : { by: row.person_id, until: view.until },
    };
    return loaded;
  }
  // A token that follows its owner holds what they hold as of this request, and nothing more.
  const own: PermissionRules.Holder =
    row.follows_owner === 1 ? person : { grants: yield* grantsOf(TOKEN_GRANTS, principal.id) };
  const loaded: Loaded = {
    actor: { kind: "token", tokenId: principal.id, personId: row.person_id },
    subject: { kind: "token", own, owner: person },
    expiresAt: row.expires_at,
    viewing: null,
  };
  return loaded;
});

interface StoredRole {
  readonly org: Ids.OrgId | null;
  readonly builtIn: boolean;
  readonly permissions: ReadonlySet<Permissions.PermissionId>;
}

export const isBuiltIn = (role: Ids.RoleId) =>
  Arr.some(Access.BUILT_IN_ROLES, ({ id }) => id === role);

const roleOf = (id: Ids.RoleId) =>
  ReadSql.use(
    (sql) => sql`
      SELECT r.id, r.organisation_id, r.permissions_json
      FROM role r WHERE r.id = ${id} AND r.deleted_at IS NULL
    `,
  ).pipe(
    Rows.oneOption(RoleRow),
    Effect.map(
      Option.match({
        onNone: (): StoredRole | undefined => undefined,
        onSome: (row) => ({
          org: row.organisation_id,
          builtIn: isBuiltIn(row.id),
          permissions: permissionsOf(row),
        }),
      }),
    ),
  );

/** Returns every scope where `role` is held by a member, an active token, or a pending invite. */
const heldOn = (role: Ids.RoleId, now: number) =>
  ReadSql.use(
    (sql) => sql`
      SELECT scope FROM membership WHERE role_id = ${role}
      UNION
      SELECT g.scope FROM token_grant g
      JOIN token t ON t.id = g.token_id AND t.revoked_at IS NULL
        AND (t.expires_at IS NULL OR t.expires_at > ${now})
      WHERE g.role_id = ${role}
      UNION
      SELECT scope FROM invite
      WHERE role_id = ${role} AND used_at IS NULL AND withdrawn_at IS NULL AND expires_at > ${now}
      UNION
      SELECT also.value FROM invite i, json_each(i.additional_scopes_json) also
      WHERE i.role_id = ${role} AND i.used_at IS NULL AND i.withdrawn_at IS NULL
        AND i.expires_at > ${now}
    `,
  ).pipe(Rows.all(ScopeRow), Effect.map(Arr.map((row) => row.scope)));

/**
 * Resolves the single explicit scope from location fields, returning `null` if multiple location
 * fields disagree so the authorizer rejects the call.
 */
const targetScope = Effect.fn("PrincipalLoader.targetScope")(function* (targets: Access.Targets) {
  const scopes: Array<Access.Scope> = [];
  if (targets.scope !== undefined) scopes.push(targets.scope);
  if (targets.unit !== undefined) scopes.push(Access.unitScope(targets.unit));
  if (targets.volume !== undefined) {
    const sql = yield* ReadSql;
    const volume = yield* sql`
      SELECT project_id FROM volume WHERE id = ${targets.volume} AND deleted_at IS NULL
    `.pipe(Rows.oneOption(Schema.Struct({ project_id: Ids.ProjectId })));
    if (Option.isNone(volume)) return null;
    scopes.push(Access.projectScope(volume.value.project_id));
  }
  if (targets.project !== undefined) scopes.push(Access.projectScope(targets.project));
  if (targets.org !== undefined) scopes.push(Access.orgScope(targets.org));
  if (scopes.length === 0) return undefined;
  const distinct = Arr.dedupe(scopes);
  return distinct.length === 1 ? distinct[0] : null;
});

interface ResourceResolution {
  readonly scope?: Access.Scope | undefined;
  readonly alsoScopes?: ReadonlyArray<Access.Scope> | undefined;
  readonly altScope?: Access.Scope | undefined;
  readonly origin?: Access.Scope | undefined;
  readonly role?: Ids.RoleId | undefined;
  /** The roles the call takes back or changes, where they are held now: a membership's, an invite's. */
  readonly taken?:
    | ReadonlyArray<{ readonly scope: Access.Scope; readonly role: Ids.RoleId }>
    | undefined;
  /** The volume whose servers the call may be held through. */
  readonly volume?: Ids.VolumeId | undefined;
}

const resolveMembershipUpdate = Effect.fn("PrincipalLoader.resolveMembershipUpdate")(function* (
  targets: Access.Targets,
  explicitScope: Access.Scope | undefined,
  resource: string,
): Effect.fn.Return<ResourceResolution | null, SqlError.SqlError, ReadSql> {
  const sql = yield* ReadSql;
  const found = yield* sql`SELECT scope, role_id FROM membership WHERE id = ${resource}`.pipe(
    Rows.oneOption(Schema.Struct({ scope: Access.Scope, role_id: Ids.RoleId })),
  );
  const row = Option.getOrUndefined(found);
  if (row === undefined || (targets.origin !== undefined && targets.origin !== row.scope)) {
    return null;
  }
  return {
    scope: explicitScope ?? row.scope,
    origin: row.scope,
    role: targets.role ?? row.role_id,
    taken: [{ scope: row.scope, role: row.role_id }],
  };
});

const matchScope = (
  rows: ReadonlyArray<{ readonly scope: Access.Scope }>,
  explicitScope: Access.Scope | undefined,
): ResourceResolution | null => {
  const [row] = rows;
  if (row === undefined || (explicitScope !== undefined && explicitScope !== row.scope)) {
    return null;
  }
  return { scope: row.scope };
};

const resolveShareRevoke = Effect.fn("PrincipalLoader.resolveShareRevoke")(function* (
  explicitScope: Access.Scope | undefined,
  resource: string,
): Effect.fn.Return<ResourceResolution | null, SqlError.SqlError, ReadSql> {
  const sql = yield* ReadSql;
  const found = yield* sql`
    SELECT scope, receiving_organisation_id FROM share
    WHERE id = ${resource} AND revoked_at IS NULL
  `.pipe(
    Rows.oneOption(Schema.Struct({ scope: Access.Scope, receiving_organisation_id: Ids.OrgId })),
  );
  if (Option.isNone(found)) return null;
  const row = found.value;
  const receiving = Access.orgScope(row.receiving_organisation_id);
  if (explicitScope !== undefined && explicitScope !== row.scope && explicitScope !== receiving) {
    return null;
  }
  return { scope: row.scope, altScope: receiving };
});

/** An invite is withdrawn whole, so from every place it joins. */
const resolveInviteWithdraw = Effect.fn("PrincipalLoader.resolveInviteWithdraw")(function* (
  explicitScope: Access.Scope | undefined,
  resource: string,
): Effect.fn.Return<ResourceResolution | null, SqlError.SqlError, ReadSql> {
  const sql = yield* ReadSql;
  const found = yield* sql`
    SELECT scope, role_id, additional_scopes_json FROM invite
    WHERE id = ${resource} AND used_at IS NULL AND withdrawn_at IS NULL
  `.pipe(Rows.all(InviteScopesRow));
  const matched = matchScope(found, explicitScope);
  const alsoScopes = Arr.flatMap(found, (row) => row.additional_scopes_json);
  // Withdrawing an invite takes back the role it would give, wherever it would give it.
  const taken = Arr.flatMap(found, (row) =>
    Arr.map([row.scope, ...row.additional_scopes_json], (scope) => ({ scope, role: row.role_id })),
  );
  return matched === null ? null : { ...matched, alsoScopes, taken };
});

/** A backup is reached through its volume while that lives: a deleted volume mounts nothing. */
const resolveBackup: ResourceResolver = (_targets, explicitScope, resource) =>
  ReadSql.use(
    (sql) => sql`
      SELECT 'project:' || b.project_id AS scope, v.id AS volume
      FROM backup b LEFT JOIN volume v ON v.id = b.volume_id AND v.deleted_at IS NULL
      WHERE b.id = ${resource}
    `,
  ).pipe(
    Rows.all(Schema.Struct({ scope: Access.Scope, volume: Schema.NullOr(Ids.VolumeId) })),
    Effect.map((rows) => {
      const matched = matchScope(rows, explicitScope);
      const volume = rows[0]?.volume ?? undefined;
      return matched === null ? null : { ...matched, volume };
    }),
  );

type ResourceResolver = (
  targets: Access.Targets,
  explicitScope: Access.Scope | undefined,
  resource: string,
) => Effect.Effect<ResourceResolution | null, SqlError.SqlError, ReadSql>;

const resolveMembershipRemove: ResourceResolver = (_targets, explicitScope, resource) =>
  ReadSql.use((sql) => sql`SELECT scope, role_id FROM membership WHERE id = ${resource}`).pipe(
    Rows.all(Schema.Struct({ scope: Access.Scope, role_id: Ids.RoleId })),
    Effect.map((rows) => {
      const matched = matchScope(rows, explicitScope);
      const [row] = rows;
      return matched === null || row === undefined
        ? null
        : { ...matched, taken: [{ scope: row.scope, role: row.role_id }] };
    }),
  );

interface ActionLoadPolicy {
  readonly tokenOwnership: "none" | "live" | "any";
  readonly resolveResource: boolean;
  readonly loadsTargetPersonGrants: boolean;
}

const DIRECT_LOAD = {
  tokenOwnership: "none",
  resolveResource: false,
  loadsTargetPersonGrants: false,
} as const;
const RESOLVED_LOAD = {
  tokenOwnership: "none",
  resolveResource: true,
  loadsTargetPersonGrants: false,
} as const;
const OWN_LIVE_TOKEN = {
  tokenOwnership: "live",
  resolveResource: false,
  loadsTargetPersonGrants: false,
} as const;
const OWN_ANY_TOKEN = {
  tokenOwnership: "any",
  resolveResource: false,
  loadsTargetPersonGrants: false,
} as const;
const TARGET_PERSON_LOAD = {
  tokenOwnership: "none",
  resolveResource: false,
  loadsTargetPersonGrants: true,
} as const;

const ACTION_LOAD_POLICIES = {
  "node.settings.update": DIRECT_LOAD,
  "node.health.read": DIRECT_LOAD,
  "node.operations.read": DIRECT_LOAD,
  "node.alerts.update": DIRECT_LOAD,
  "recipe.write": DIRECT_LOAD,
  "org.create": DIRECT_LOAD,
  "org.read": DIRECT_LOAD,
  "org.update": DIRECT_LOAD,
  "org.delete": DIRECT_LOAD,
  "org.setBudget": DIRECT_LOAD,
  "org.addPortRange": DIRECT_LOAD,
  "org.releasePortRange": DIRECT_LOAD,
  "org.setPortRanges": DIRECT_LOAD,
  "org.setRecipePolicy": DIRECT_LOAD,
  "org.setDomainVerification": DIRECT_LOAD,
  "role.list": DIRECT_LOAD,
  "role.create": DIRECT_LOAD,
  "role.update": DIRECT_LOAD,
  "role.delete": DIRECT_LOAD,
  "member.list": DIRECT_LOAD,
  "member.grant": DIRECT_LOAD,
  "member.update": RESOLVED_LOAD,
  "member.remove": RESOLVED_LOAD,
  "invite.list": DIRECT_LOAD,
  "invite.create": DIRECT_LOAD,
  "invite.withdraw": RESOLVED_LOAD,
  "invite.remove": DIRECT_LOAD,
  "invite.accept": DIRECT_LOAD,
  "session.revoke": DIRECT_LOAD,
  "pin.update": DIRECT_LOAD,
  "token.list": DIRECT_LOAD,
  "token.mint": DIRECT_LOAD,
  "token.update": OWN_LIVE_TOKEN,
  "token.revoke": OWN_ANY_TOKEN,
  "share.list": DIRECT_LOAD,
  "share.create": DIRECT_LOAD,
  "share.revoke": RESOLVED_LOAD,
  "project.create": DIRECT_LOAD,
  "project.update": DIRECT_LOAD,
  "project.delete": DIRECT_LOAD,
  "unit.create": DIRECT_LOAD,
  "unit.custom": DIRECT_LOAD,
  "unit.update": DIRECT_LOAD,
  "unit.resize": DIRECT_LOAD,
  "unit.delete": DIRECT_LOAD,
  "unit.forward": DIRECT_LOAD,
  "volume.create": DIRECT_LOAD,
  "volume.read": DIRECT_LOAD,
  "volume.update": DIRECT_LOAD,
  "volume.setBackupPolicy": DIRECT_LOAD,
  "volume.delete": DIRECT_LOAD,
  "volume.acceptDirectory": DIRECT_LOAD,
  "volume.restore": DIRECT_LOAD,
  "backup.list": RESOLVED_LOAD,
  "backup.create": DIRECT_LOAD,
  "backup.delete": RESOLVED_LOAD,
  "backup.download": RESOLVED_LOAD,
  "backupPolicy.update": DIRECT_LOAD,
  "backupPolicy.delete": DIRECT_LOAD,
  "build.list": DIRECT_LOAD,
  "build.create": DIRECT_LOAD,
  "build.cancel": DIRECT_LOAD,
  "console.read": DIRECT_LOAD,
  "console.write": DIRECT_LOAD,
  "console.exec": DIRECT_LOAD,
  "power.read": DIRECT_LOAD,
  "power.start": DIRECT_LOAD,
  "power.stop": DIRECT_LOAD,
  "power.restart": DIRECT_LOAD,
  "power.update": DIRECT_LOAD,
  "power.startNew": DIRECT_LOAD,
  "alert.update": DIRECT_LOAD,
  "alert.updateOwn": DIRECT_LOAD,
  "files.read": DIRECT_LOAD,
  "files.write": DIRECT_LOAD,
  "files.remove": DIRECT_LOAD,
  "files.saveAndRestart": DIRECT_LOAD,
  "config.read": DIRECT_LOAD,
  "config.write": DIRECT_LOAD,
  "secret.reveal": DIRECT_LOAD,
  "secret.write": DIRECT_LOAD,
  "network.read": DIRECT_LOAD,
  "network.write": DIRECT_LOAD,
  "integration.write": DIRECT_LOAD,
  "gateway.reconcile": DIRECT_LOAD,
  "access.read": DIRECT_LOAD,
  "person.list": DIRECT_LOAD,
  "person.create": DIRECT_LOAD,
  "person.update": DIRECT_LOAD,
  "person.resetPassword": TARGET_PERSON_LOAD,
  "person.view": TARGET_PERSON_LOAD,
  "person.revokeSessions": DIRECT_LOAD,
  "system.read": DIRECT_LOAD,
  "system.update": DIRECT_LOAD,
  "system.builds.read": DIRECT_LOAD,
  "system.builds.update": DIRECT_LOAD,
  "systemBackup.create": DIRECT_LOAD,
  "systemBackup.delete": DIRECT_LOAD,
  "masterKey.manage": DIRECT_LOAD,
} as const satisfies Readonly<Record<Access.Action, ActionLoadPolicy>>;

type ResourceResolvedAction = {
  readonly [A in Access.Action]: (typeof ACTION_LOAD_POLICIES)[A]["resolveResource"] extends true
    ? A
    : never;
}[Access.Action];

const RESOURCE_RESOLVERS: Readonly<Record<ResourceResolvedAction, ResourceResolver>> = {
  "member.update": resolveMembershipUpdate,
  "member.remove": resolveMembershipRemove,
  "invite.withdraw": (_targets, explicitScope, resource) =>
    resolveInviteWithdraw(explicitScope, resource),
  "share.revoke": (_targets, explicitScope, resource) =>
    resolveShareRevoke(explicitScope, resource),
  "backup.list": resolveBackup,
  "backup.delete": resolveBackup,
  "backup.download": resolveBackup,
};

const isResourceResolvedAction = (action: Access.Action): action is ResourceResolvedAction =>
  Object.hasOwn(RESOURCE_RESOLVERS, action);

const resolveResource = (
  action: Access.Action,
  targets: Access.Targets,
  explicitScope: Access.Scope | undefined,
): Effect.Effect<ResourceResolution | null, SqlError.SqlError, ReadSql> => {
  const resource = targets.resource;
  if (resource === undefined || !isResourceResolvedAction(action)) {
    return Effect.succeed({
      scope: explicitScope,
      origin: targets.origin,
      role: targets.role,
      volume: targets.volume,
    });
  }
  return RESOURCE_RESOLVERS[action](targets, explicitScope, resource);
};

const mountersOf = (volume: Ids.VolumeId | undefined) =>
  volume === undefined
    ? Effect.succeed([])
    : ReadSql.use((sql) => sql`SELECT unit_id FROM mount WHERE volume_id = ${volume}`).pipe(
        Rows.all(Schema.Struct({ unit_id: Ids.UnitId })),
        Effect.map(Arr.map((row) => Access.unitScope(row.unit_id))),
      );

/**
 * Where a role may be held. On the node: the built-in roles and the node's own. Inside an
 * organisation: its own roles and the built-in ones that hold nothing of the node.
 */
const usableOn = (role: StoredRole, place: Place) => {
  if (place.kind === "node") return role.org === null;
  if (role.org !== null) return role.org === place.org;
  return role.builtIn && !Arr.some([...role.permissions], (id) => Permissions.NODE_ONLY.has(id));
};

interface Wanted {
  readonly scope: Access.Scope;
  /** The role handed out; `undefined` for a permission granted with none. */
  readonly role: StoredRole | undefined;
  readonly permissions: ReadonlySet<Permissions.PermissionId>;
}

const fits = ({ permissions, role }: Wanted, place: Place) =>
  role === undefined
    ? place.kind === "node" || !Arr.some([...permissions], (id) => Permissions.NODE_ONLY.has(id))
    : usableOn(role, place);

/** Resolves wanted grants to places; fails with `undefined` under `strict`, whereas role edits skip deleted scopes. */
const handedOf = (
  wanted: ReadonlyArray<Wanted>,
  places: ReadonlyMap<string, Place>,
  strict: boolean,
): ReadonlyArray<PermissionRules.Grant> | undefined => {
  const handed: Array<PermissionRules.Grant> = [];
  for (const grant of wanted) {
    const place = places.get(grant.scope);
    if (place !== undefined && fits(grant, place)) {
      handed.push({ place, permissions: grant.permissions });
    } else if (strict) {
      return undefined;
    }
  }
  return handed;
};

const grantsWanted = Effect.fn("PrincipalLoader.grantsWanted")(function* (
  grants: ReadonlyArray<Access.TokenGrant>,
) {
  const wanted: Array<Wanted> = [];
  for (const grant of grants) {
    if ("roleId" in grant) {
      const role = yield* roleOf(grant.roleId);
      if (role === undefined) return undefined;
      wanted.push({ scope: grant.scope, role, permissions: role.permissions });
    } else {
      const permissions = Permissions.closed([grant.permission]);
      wanted.push({ scope: grant.scope, role: undefined, permissions });
    }
  }
  return wanted;
});

/**
 * The grants of `asked` that `token` does not hold already, each told by its place and its role or
 * permission: another role in place of one held is new. What it keeps hands nothing out, so it is
 * left out whole: its place may be gone, or beyond what the owner holds now, where it gives nothing.
 */
const newTo = Effect.fn("PrincipalLoader.newTo")(function* (
  token: string,
  asked: ReadonlyArray<Access.TokenGrant>,
) {
  const sql = yield* ReadSql;
  const stored = yield* sql`
    SELECT scope, role_id, permission FROM token_grant WHERE token_id = ${token}
  `.pipe(Rows.all(TokenGrantRow));
  return Arr.filter(
    asked,
    (grant) =>
      !Arr.some(
        stored,
        (row) =>
          row.scope === grant.scope &&
          ("roleId" in grant ? row.role_id === grant.roleId : row.permission === grant.permission),
      ),
  );
});

/**
 * What an edit adds to `role` on every place it is held. Keeping what it holds, or taking some
 * away, hands nothing out: an edit that adds nothing wants nothing, not even the floor.
 */
const addedTo = Effect.fn("PrincipalLoader.addedTo")(function* (
  roleId: Ids.RoleId,
  role: StoredRole,
  asked: ReadonlyArray<Access.Permission>,
  now: number,
) {
  const added = new Set(
    Arr.filter([...Permissions.closed(asked)], (id) => !role.permissions.has(id)),
  );
  if (added.size === 0) return [];
  const scopes = yield* heldOn(roleId, now);
  return Arr.map(scopes, (scope): Wanted => ({ scope, role, permissions: added }));
});

/**
 * What an edit takes away from `role` on every place it is held: taking a permission from those who
 * hold the role takes covering it there, as giving it does.
 */
const removedFrom = Effect.fn("PrincipalLoader.removedFrom")(function* (
  roleId: Ids.RoleId,
  role: StoredRole,
  asked: ReadonlyArray<Access.Permission>,
  now: number,
) {
  const kept = Permissions.closed(asked);
  const removed = new Set(Arr.filter([...role.permissions], (id) => !kept.has(id)));
  if (removed.size === 0) return [];
  const scopes = yield* heldOn(roleId, now);
  return Arr.map(scopes, (scope): Wanted => ({ scope, role, permissions: removed }));
});

/** What the action takes back: the roles it names where they are held, or what a role edit removes. */
const takenOf = Effect.fn("PrincipalLoader.takenOf")(function* (
  action: Access.Action,
  targets: Access.Targets,
  taken: NonNullable<ResourceResolution["taken"]>,
  roleId: Ids.RoleId | undefined,
  role: StoredRole | undefined,
  now: number,
) {
  const held = yield* Effect.forEach(
    taken,
    (each) =>
      Effect.map(roleOf(each.role), (found): ReadonlyArray<Wanted> =>
        found === undefined
          ? []
          : [{ scope: each.scope, role: found, permissions: found.permissions }],
      ),
    { concurrency: 1 },
  );
  const removed =
    action === "role.update" && roleId !== undefined && role !== undefined
      ? yield* removedFrom(roleId, role, targets.permissions ?? [], now)
      : [];
  return [...Arr.flatten(held), ...removed];
});

/** What the action hands out: for an edit of a role or a token, only what it adds. */
const wantedOf = Effect.fn("PrincipalLoader.wantedOf")(function* (
  action: Access.Action,
  targets: Access.Targets,
  scope: Access.Scope | undefined,
  roleId: Ids.RoleId | undefined,
  role: StoredRole | undefined,
  now: number,
) {
  if (targets.grants !== undefined) {
    const kept = action === "token.update" ? targets.resource : undefined;
    return yield* grantsWanted(
      kept === undefined ? targets.grants : yield* newTo(kept, targets.grants),
    );
  }
  if (role === undefined || roleId === undefined) return [];
  if (action === "role.update") {
    return yield* addedTo(roleId, role, targets.permissions ?? [], now);
  }
  return scope === undefined ? [] : [{ scope, role, permissions: role.permissions }];
});

const present = (places: ReadonlyMap<string, Place>, scopes: ReadonlyArray<string>) =>
  Arr.flatMap(scopes, (scope) => {
    const place = places.get(scope);
    return place === undefined ? [] : [place];
  });

export const ownsToken = (person: Ids.PersonId, token: string, now: number, live: boolean) =>
  ReadSql.use((sql) => {
    const unexpired = sql`(expires_at IS NULL OR expires_at > ${now})`;
    const where = sql.and([
      sql`id = ${token}`,
      sql`person_id = ${person}`,
      sql`revoked_at IS NULL`,
      ...(live ? [unexpired] : []),
    ]);
    return sql`SELECT count(*) AS count FROM token WHERE ${where}`;
  }).pipe(
    Rows.count,
    Effect.map((count) => count > 0),
  );

export const ownsTarget = (
  actor: Caller,
  action: Access.Action,
  targets: Access.Targets,
  now: number,
): Effect.Effect<boolean, SqlError.SqlError, ReadSql> => {
  const ownership = ACTION_LOAD_POLICIES[action].tokenOwnership;
  switch (ownership) {
    case "none":
      return Effect.succeed(true);
    case "live":
      return targets.resource === undefined
        ? Effect.succeed(false)
        : ownsToken(actor.personId, targets.resource, now, true);
    case "any":
      return targets.resource === undefined
        ? Effect.succeed(false)
        : ownsToken(actor.personId, targets.resource, now, false);
  }
};

const isPersonId = Schema.is(Ids.PersonId);

const heldBy = (person: string | undefined) =>
  person !== undefined && isPersonId(person) ? grantsOf(MEMBERSHIPS, person) : Effect.succeed([]);

const recipesOnlyIn = (org: Ids.OrgId) =>
  ReadSql.use((sql) => sql`SELECT recipes_only FROM organisation WHERE id = ${org}`).pipe(
    Rows.oneOption(Schema.Struct({ recipes_only: SqliteBoolean })),
    Effect.map((row) => Option.isSome(row) && row.value.recipes_only === 1),
  );

/** Resolves action targets into matrix `Facts`, returning `undefined` if any referenced row is missing. */
export const resolveFacts = Effect.fn("PrincipalLoader.resolveFacts")(function* (
  action: Access.Action,
  targets: Access.Targets,
  now: number,
) {
  const explicitScope = yield* targetScope(targets);
  if (explicitScope === null) return undefined;
  const resolved = yield* resolveResource(action, targets, explicitScope);
  if (resolved === null) return undefined;
  const { alsoScopes = [], altScope, origin, role: roleId, scope, taken, volume } = resolved;
  const role = roleId === undefined ? undefined : yield* roleOf(roleId);
  if (roleId !== undefined && role === undefined) return undefined;
  const wanted = yield* wantedOf(action, targets, scope, roleId, role, now);
  if (wanted === undefined) return undefined;
  const mounters = yield* mountersOf(volume);
  const takenBack = yield* takenOf(action, targets, taken ?? [], roleId, role, now);
  const letIn = ACTION_LOAD_POLICIES[action].loadsTargetPersonGrants
    ? yield* heldBy(targets.resource)
    : [];
  const named = Arr.filter([scope, origin, ...alsoScopes], (held) => held !== undefined);
  const places = yield* resolvePlaces([
    ...named,
    ...(altScope === undefined ? [] : [altScope]),
    ...mounters,
    ...Arr.map(wanted, (grant) => grant.scope),
    ...Arr.map(takenBack, (grant) => grant.scope),
  ]);
  const handed = handedOf(wanted, places, action !== "role.update");
  // A role that no longer fits where it is held gives nothing there, and so guards nothing.
  const takenGrants = handedOf(takenBack, places, false) ?? [];
  const place = scope === undefined ? undefined : places.get(scope);
  const altPlace = altScope === undefined ? undefined : places.get(altScope);
  const roleFits = role === undefined || place === undefined || usableOn(role, place);
  const missingPrimary =
    altScope === undefined
      ? present(places, named).length < named.length
      : place === undefined && altPlace === undefined;
  if (handed === undefined || !roleFits || missingPrimary) {
    return undefined;
  }
  const facts: PermissionRules.Facts = {
    place,
    alsoPlaces: present(places, alsoScopes),
    altPlace,
    origin: origin === undefined ? undefined : places.get(origin),
    mounters: present(places, mounters),
    handed,
    taken: takenGrants,
    letIn,
    recipesOnly:
      place !== undefined && place.kind !== "node" && PermissionRules.bindsRecipePolicy(action)
        ? yield* recipesOnlyIn(place.org)
        : undefined,
  };
  return facts;
});
