import { Access, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient, type SqlError } from "effect/sql";

import * as Rows from "#store/Rows.ts";

import { Unauthenticated } from "./Errors.ts";
import * as PermissionMatrix from "./PermissionMatrix.ts";

/** Credential identifier presented by a request; standing and grants are always loaded fresh. */
export type Principal =
  | { readonly kind: "session"; readonly id: Ids.SessionId }
  | { readonly kind: "token"; readonly id: Ids.TokenId };

export type Actor =
  | {
      readonly kind: "person";
      readonly personId: Ids.PersonId;
      readonly sessionId: Ids.SessionId;
      readonly nodeAdmin: boolean;
    }
  | { readonly kind: "token"; readonly tokenId: Ids.TokenId; readonly personId: Ids.PersonId }
  | { readonly kind: "system"; readonly reason: string };

export type Caller = Exclude<Actor, { readonly kind: "system" }>;
export type System = Extract<Actor, { readonly kind: "system" }>;

export const actorKey = (actor: Actor): Access.Actor => {
  if (actor.kind === "system") return "system";
  return actor.kind === "person" ? `person:${actor.personId}` : `token:${actor.tokenId}`;
};

export interface Loaded {
  readonly actor: Caller;
  readonly subject: PermissionMatrix.Subject;
}

export const LEVEL_COLUMNS = {
  console_level: Access.Level,
  power_level: Access.Level,
  data_level: Access.Level,
  configuration_level: Access.Level,
  network_level: Access.Level,
  access_level: Access.Level,
};

type LevelRow = Schema.Struct<typeof LEVEL_COLUMNS>["Type"];

export const levelsOf = (row: LevelRow): Access.Levels =>
  PermissionMatrix.clampLevels({
    console: row.console_level,
    power: row.power_level,
    data: row.data_level,
    config: row.configuration_level,
    network: row.network_level,
    access: row.access_level,
  });

const SqliteBoolean = Schema.Literals([0, 1]);

const HolderRow = Schema.Struct({
  person_id: Ids.PersonId,
  node_admin: SqliteBoolean,
  secret_hash: Schema.String,
});
const GrantRow = Schema.Struct({ scope: Access.Scope, ...LEVEL_COLUMNS });
const PlaceRow = Schema.Struct({
  scope: Schema.String,
  org: Schema.NullOr(Ids.OrgId),
  project: Schema.NullOr(Ids.ProjectId),
  unit: Schema.NullOr(Ids.UnitId),
});
const RoleRow = Schema.Struct({ organisation_id: Schema.NullOr(Ids.OrgId), ...LEVEL_COLUMNS });
const ScopeRow = Schema.Struct({ scope: Access.Scope });
const encodeScopes = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

const placeOf = (row: typeof PlaceRow.Type): PermissionMatrix.Place | undefined => {
  if (row.org === null) return undefined;
  if (row.project === null) return { kind: "org", org: row.org };
  return row.unit === null
    ? { kind: "project", org: row.org, project: row.project }
    : { kind: "unit", org: row.org, project: row.project, unit: row.unit };
};

export const resolvePlaces = Effect.fn("PrincipalLoader.resolvePlaces")(function* (
  scopes: ReadonlyArray<string>,
) {
  if (scopes.length === 0) return new Map<string, PermissionMatrix.Place>();
  const sql = yield* SqlClient.SqlClient;
  const wanted = yield* Effect.orDie(encodeScopes(Arr.dedupe(scopes)));
  const rows = yield* sql`
    SELECT wanted.value AS scope,
      coalesce(o.id, po.id, uo.id) AS org,
      CASE WHEN po.id IS NOT NULL THEN p.id WHEN uo.id IS NOT NULL THEN up.id ELSE NULL END AS project,
      CASE WHEN uo.id IS NOT NULL THEN u.id ELSE NULL END AS unit
    FROM json_each(${wanted}) AS wanted
    LEFT JOIN organisations o
      ON wanted.value GLOB 'org:org_*' AND o.id = substr(wanted.value, 5) AND o.deleted_at IS NULL
    LEFT JOIN projects p
      ON wanted.value GLOB 'project:prj_*' AND p.id = substr(wanted.value, 9) AND p.deleted_at IS NULL
    LEFT JOIN organisations po ON po.id = p.organisation_id AND po.deleted_at IS NULL
    LEFT JOIN units u
      ON wanted.value GLOB 'unit:unt_*' AND u.id = substr(wanted.value, 6) AND u.deleted_at IS NULL
    LEFT JOIN projects up ON up.id = u.project_id AND up.deleted_at IS NULL
    LEFT JOIN organisations uo ON uo.id = up.organisation_id AND uo.deleted_at IS NULL
  `.pipe(Rows.all(PlaceRow));
  return new Map(
    Arr.flatMap(rows, (row) => {
      const place = placeOf(row);
      return place === undefined ? [] : [[row.scope, place] as const];
    }),
  );
});

const grantsOf = Effect.fn("PrincipalLoader.grantsOf")(function* (
  holder: { readonly table: "memberships" | "token_grants"; readonly column: string },
  id: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT held.scope, r.console_level, r.power_level, r.data_level, r.configuration_level,
      r.network_level, r.access_level
    FROM ${sql(holder.table)} AS held
    JOIN roles r ON r.id = held.role_id AND r.deleted_at IS NULL
    WHERE held.${sql(holder.column)} = ${id}
  `.pipe(Rows.all(GrantRow));
  const places = yield* resolvePlaces(Arr.map(rows, (row) => row.scope));
  return Arr.flatMap(rows, (row): ReadonlyArray<PermissionMatrix.Grant> => {
    const place = places.get(row.scope);
    return place === undefined ? [] : [{ place, levels: levelsOf(row) }];
  });
});

const MEMBERSHIPS = { table: "memberships", column: "person_id" } as const;
const TOKEN_GRANTS = { table: "token_grants", column: "token_id" } as const;

const sessionHolder = (sql: SqlClient.SqlClient, id: Ids.SessionId, now: number) => sql`
  SELECT s.person_id, p.node_admin, s.secret_hash FROM sessions s
  JOIN persons p ON p.id = s.person_id AND p.deactivated_at IS NULL AND p.disabled_at IS NULL
  WHERE s.id = ${id} AND s.revoked_at IS NULL AND s.expires_at > ${now}
`;

const tokenHolder = (sql: SqlClient.SqlClient, id: Ids.TokenId, now: number) => sql`
  SELECT t.person_id, p.node_admin, t.secret_hash FROM tokens t
  JOIN persons p ON p.id = t.person_id AND p.deactivated_at IS NULL AND p.disabled_at IS NULL
  WHERE t.id = ${id} AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > ${now})
`;

/** Returns the active credential row if it is unrevoked, unexpired, and its person is active. */
export const standing = (principal: Principal, now: number) =>
  SqlClient.SqlClient.use((sql) =>
    principal.kind === "session"
      ? sessionHolder(sql, principal.id, now)
      : tokenHolder(sql, principal.id, now),
  ).pipe(Rows.oneOption(HolderRow), Effect.map(Option.getOrUndefined));

export const loadSubject = Effect.fn("PrincipalLoader.loadSubject")(function* (
  principal: Principal,
  now: number,
) {
  const row = yield* standing(principal, now);
  if (row === undefined) {
    return yield* Unauthenticated.make({});
  }
  const person: PermissionMatrix.Holder = {
    nodeAdmin: row.node_admin === 1,
    grants: yield* grantsOf(MEMBERSHIPS, row.person_id),
  };
  if (principal.kind === "session") {
    const loaded: Loaded = {
      actor: {
        kind: "person",
        personId: row.person_id,
        sessionId: principal.id,
        nodeAdmin: person.nodeAdmin,
      },
      subject: { kind: "person", holder: person },
    };
    return loaded;
  }
  const own: PermissionMatrix.Holder = {
    nodeAdmin: false,
    grants: yield* grantsOf(TOKEN_GRANTS, principal.id),
  };
  const loaded: Loaded = {
    actor: { kind: "token", tokenId: principal.id, personId: row.person_id },
    subject: { kind: "token", own, owner: person },
  };
  return loaded;
});

export const loadPerson = Effect.fn("PrincipalLoader.loadPerson")(function* (
  personId: Ids.PersonId,
) {
  const sql = yield* SqlClient.SqlClient;
  const row = yield* sql`
    SELECT node_admin FROM persons
    WHERE id = ${personId} AND deactivated_at IS NULL AND disabled_at IS NULL
  `.pipe(Rows.oneOption(Schema.Struct({ node_admin: SqliteBoolean })));
  if (Option.isNone(row)) return undefined;
  const holder: PermissionMatrix.Holder = {
    nodeAdmin: row.value.node_admin === 1,
    grants: yield* grantsOf(MEMBERSHIPS, personId),
  };
  return holder;
});

interface StoredRole {
  readonly org: Ids.OrgId | null;
  readonly levels: Access.Levels;
}

const roleOf = (id: Ids.RoleId) =>
  SqlClient.SqlClient.use(
    (sql) => sql`
      SELECT organisation_id, console_level, power_level, data_level, configuration_level,
        network_level, access_level
      FROM roles WHERE id = ${id} AND deleted_at IS NULL
    `,
  ).pipe(
    Rows.oneOption(RoleRow),
    Effect.map(
      Option.match({
        onNone: (): StoredRole | undefined => undefined,
        onSome: (row) => ({ org: row.organisation_id, levels: levelsOf(row) }),
      }),
    ),
  );

/** Returns every scope where `role` is held by a member, an active token, or a pending invite. */
const heldOn = (role: Ids.RoleId, now: number) =>
  SqlClient.SqlClient.use(
    (sql) => sql`
      SELECT scope FROM memberships WHERE role_id = ${role}
      UNION
      SELECT g.scope FROM token_grants g
      JOIN tokens t ON t.id = g.token_id AND t.revoked_at IS NULL
        AND (t.expires_at IS NULL OR t.expires_at > ${now})
      WHERE g.role_id = ${role}
      UNION
      SELECT scope FROM invites
      WHERE role_id = ${role} AND used_at IS NULL AND withdrawn_at IS NULL AND expires_at > ${now}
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
    const sql = yield* SqlClient.SqlClient;
    const volume = yield* sql`
      SELECT project_id FROM volumes WHERE id = ${targets.volume} AND deleted_at IS NULL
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
  readonly altScope?: Access.Scope | undefined;
  readonly origin?: Access.Scope | undefined;
  readonly role?: Ids.RoleId | undefined;
}

const resolveMembershipUpdate = Effect.fn("PrincipalLoader.resolveMembershipUpdate")(function* (
  targets: Access.Targets,
  explicitScope: Access.Scope | undefined,
  resource: string,
): Effect.fn.Return<ResourceResolution | null, SqlError.SqlError, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const found = yield* sql`SELECT scope, role_id FROM memberships WHERE id = ${resource}`.pipe(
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
): Effect.fn.Return<ResourceResolution | null, SqlError.SqlError, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const found = yield* sql`
    SELECT scope, receiving_organisation_id FROM shares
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

type ResourceResolver = (
  targets: Access.Targets,
  explicitScope: Access.Scope | undefined,
  resource: string,
) => Effect.Effect<ResourceResolution | null, SqlError.SqlError, SqlClient.SqlClient>;

const scopedResolver =
  (
    query: (
      resource: string,
    ) => Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError, SqlClient.SqlClient>,
  ): ResourceResolver =>
  (_targets, explicitScope, resource) =>
    query(resource).pipe(
      Rows.all(ScopeRow),
      Effect.map((rows) => matchScope(rows, explicitScope)),
    );

const RESOURCE_RESOLVERS: Readonly<Partial<Record<Access.Action, ResourceResolver>>> = {
  "member.update": resolveMembershipUpdate,
  "member.remove": scopedResolver((resource) =>
    SqlClient.SqlClient.use((sql) => sql`SELECT scope FROM memberships WHERE id = ${resource}`),
  ),
  "invite.withdraw": scopedResolver((resource) =>
    SqlClient.SqlClient.use(
      (sql) => sql`
      SELECT scope FROM invites
      WHERE id = ${resource} AND used_at IS NULL AND withdrawn_at IS NULL
    `,
    ),
  ),
  "share.revoke": (_targets, explicitScope, resource) =>
    resolveShareRevoke(explicitScope, resource),
};

/** Resolves resource-addressed mutations inside the caller's transaction so checks and writes stay consistent. */
const resolveResource = (
  action: Access.Action,
  targets: Access.Targets,
  explicitScope: Access.Scope | undefined,
): Effect.Effect<ResourceResolution | null, SqlError.SqlError, SqlClient.SqlClient> => {
  const resource = targets.resource;
  const resolver = resource === undefined ? undefined : RESOURCE_RESOLVERS[action];
  return resolver === undefined || resource === undefined
    ? Effect.succeed({ scope: explicitScope, origin: targets.origin, role: targets.role })
    : resolver(targets, explicitScope, resource);
};

const mountersOf = (volume: Ids.VolumeId | undefined) =>
  volume === undefined
    ? Effect.succeed([])
    : SqlClient.SqlClient.use(
        (sql) => sql`SELECT unit_id FROM mounts WHERE volume_id = ${volume}`,
      ).pipe(
        Rows.all(Schema.Struct({ unit_id: Ids.UnitId })),
        Effect.map(Arr.map((row) => Access.unitScope(row.unit_id))),
      );

const usableOn = (role: StoredRole, place: PermissionMatrix.Place) =>
  role.org === null || role.org === place.org;

interface Wanted {
  readonly scope: Access.Scope;
  readonly role: StoredRole;
  readonly levels: Access.Levels;
}

/** Resolves wanted grants to places; fails with `undefined` under `strict`, whereas role edits skip deleted scopes. */
const handedOf = (
  wanted: ReadonlyArray<Wanted>,
  places: ReadonlyMap<string, PermissionMatrix.Place>,
  strict: boolean,
): ReadonlyArray<PermissionMatrix.Grant> | undefined => {
  const handed: Array<PermissionMatrix.Grant> = [];
  for (const { levels, role, scope } of wanted) {
    const place = places.get(scope);
    if (place !== undefined && usableOn(role, place)) {
      handed.push({ place, levels });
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
    const role = yield* roleOf(grant.roleId);
    if (role === undefined) return undefined;
    wanted.push({ scope: grant.scope, role, levels: role.levels });
  }
  return wanted;
});

const wantedOf = Effect.fn("PrincipalLoader.wantedOf")(function* (
  action: Access.Action,
  targets: Access.Targets,
  scope: Access.Scope | undefined,
  roleId: Ids.RoleId | undefined,
  role: StoredRole | undefined,
  now: number,
) {
  if (targets.grants !== undefined) return yield* grantsWanted(targets.grants);
  if (role === undefined || roleId === undefined) return [];
  if (action === "role.update") {
    const levels = targets.levels ?? role.levels;
    const scopes = yield* heldOn(roleId, now);
    return Arr.map(scopes, (held): Wanted => ({ scope: held, role, levels }));
  }
  return scope === undefined ? [] : [{ scope, role, levels: role.levels }];
});

const present = (
  places: ReadonlyMap<string, PermissionMatrix.Place>,
  scopes: ReadonlyArray<string>,
) =>
  Arr.flatMap(scopes, (scope) => {
    const place = places.get(scope);
    return place === undefined ? [] : [place];
  });

export const ownsToken = (person: Ids.PersonId, token: string, now: number, live: boolean) =>
  SqlClient.SqlClient.use((sql) => {
    const unexpired = sql`(expires_at IS NULL OR expires_at > ${now})`;
    const where = sql.and([
      sql`id = ${token}`,
      sql`person_id = ${person}`,
      sql`revoked_at IS NULL`,
      ...(live ? [unexpired] : []),
    ]);
    return sql`SELECT count(*) AS count FROM tokens WHERE ${where}`;
  }).pipe(
    Rows.count,
    Effect.map((count) => count > 0),
  );

const OWN_TOKEN: Readonly<Partial<Record<Access.Action, { readonly live: boolean }>>> = {
  "token.update": { live: true },
  "token.revoke": { live: false },
};

export const ownsTarget = (
  actor: Caller,
  action: Access.Action,
  targets: Access.Targets,
  now: number,
): Effect.Effect<boolean, SqlError.SqlError, SqlClient.SqlClient> => {
  const own = OWN_TOKEN[action];
  if (own === undefined) return Effect.succeed(true);
  return targets.resource === undefined
    ? Effect.succeed(false)
    : ownsToken(actor.personId, targets.resource, now, own.live);
};

const recipesOnlyIn = (org: Ids.OrgId) =>
  SqlClient.SqlClient.use(
    (sql) => sql`SELECT recipes_only FROM organisations WHERE id = ${org}`,
  ).pipe(
    Rows.oneOption(Schema.Struct({ recipes_only: SqliteBoolean })),
    Effect.map((row) => Option.isSome(row) && row.value.recipes_only === 1),
  );

const runsNoRecipe = (unit: Ids.UnitId) =>
  SqlClient.SqlClient.use(
    (sql) => sql`SELECT count(*) AS count FROM units WHERE id = ${unit} AND recipe_id IS NULL`,
  ).pipe(
    Rows.count,
    Effect.map((count) => count > 0),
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
  const { altScope, origin, role: roleId, scope } = resolved;
  const role = roleId === undefined ? undefined : yield* roleOf(roleId);
  if (roleId !== undefined && role === undefined) return undefined;
  const wanted = yield* wantedOf(action, targets, scope, roleId, role, now);
  if (wanted === undefined) return undefined;
  const mounters = yield* mountersOf(targets.volume);
  const named = Arr.filter([scope, origin], (held) => held !== undefined);
  const places = yield* resolvePlaces([
    ...named,
    ...(altScope === undefined ? [] : [altScope]),
    ...mounters,
    ...Arr.map(wanted, (grant) => grant.scope),
  ]);
  const handed = handedOf(wanted, places, action !== "role.update");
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
  const facts: PermissionMatrix.Facts = {
    place,
    altPlace,
    origin: origin === undefined ? undefined : places.get(origin),
    mounters: present(places, mounters),
    handed,
    recipesOnly:
      place !== undefined && PermissionMatrix.bindsRecipePolicy(action)
        ? yield* recipesOnlyIn(place.org)
        : undefined,
    customUnit:
      place?.kind === "unit" && PermissionMatrix.weighsCustomUnit(action)
        ? yield* runsNoRecipe(place.unit)
        : undefined,
  };
  return facts;
});
