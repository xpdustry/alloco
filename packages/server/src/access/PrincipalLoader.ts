/** Reads who calls and what their call is about, fresh from the caller's own snapshot. */
import { Access, Actions, Ids, Permissions } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Statement } from "effect/sql";

import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import { Unauthenticated } from "./AccessErrors.ts";
import * as PermissionRules from "./PermissionRules.ts";
import { NODE, type Place } from "./PermissionRules.ts";

/** The credential a request presents; what it stands for is always loaded fresh. */
export type Principal =
  | { readonly kind: "session"; readonly id: Ids.SessionId }
  | { readonly kind: "token"; readonly id: Ids.TokenId };

export type Caller =
  | {
      readonly kind: "person";
      readonly personId: Ids.PersonId;
      readonly sessionId: Ids.SessionId;
    }
  | { readonly kind: "token"; readonly tokenId: Ids.TokenId; readonly personId: Ids.PersonId };
export type System = { readonly kind: "system"; readonly reason: string };
export type Actor = Caller | System;

export const actorKey = (actor: Actor): Access.Actor => {
  if (actor.kind === "system") return "system";
  return actor.kind === "person" ? `person:${actor.personId}` : `token:${actor.tokenId}`;
};

export interface Loaded {
  readonly actor: Caller;
  readonly subject: PermissionRules.Subject;
  /** When the credential, or the view it has open, ends by the clock alone; `null` for never. */
  readonly expiresAt: number | null;
  /**
   * Set while the person `by` sees the node as `actor`, whose rights these are. They change
   * nothing: the authorizer refuses it.
   */
  readonly viewing: { readonly by: Ids.PersonId; readonly until: number } | null;
}

const encodeStrings = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

const LocatedRow = Schema.Struct({
  scope: Schema.String,
  org: Ids.OrgId,
  project: Schema.NullOr(Ids.ProjectId),
  unit: Schema.NullOr(Ids.UnitId),
  path: Schema.fromJsonString(Schema.Array(Schema.NullOr(Schema.String))),
});

const placeOf = ({ org, project, unit }: typeof LocatedRow.Type): Place => {
  if (project === null) return { kind: "org", org };
  return unit === null ? { kind: "project", org, project } : { kind: "unit", org, project, unit };
};

/** Where each live scope is, and its names from its organisation in. One that is gone is left out. */
export const locate = Effect.fn("PrincipalLoader.locate")(function* (
  scopes: ReadonlyArray<string>,
) {
  const found = new Map<string, { readonly place: Place; readonly path: ReadonlyArray<string> }>();
  if (scopes.includes(Access.NODE_SCOPE)) found.set(Access.NODE_SCOPE, { place: NODE, path: [] });
  const inside = Arr.dedupe(scopes).filter((scope) => scope !== Access.NODE_SCOPE);
  if (inside.length === 0) return found;
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT wanted.value AS scope, o.id AS org, p.id AS project, u.id AS unit,
      json_array(o.name, p.name, u.name) AS path
    FROM json_each(${yield* Effect.orDie(encodeStrings(inside))}) AS wanted
    LEFT JOIN unit u
      ON wanted.value GLOB 'unit:*' AND u.id = substr(wanted.value, 6) AND u.deleted_at IS NULL
    LEFT JOIN project p ON p.deleted_at IS NULL AND p.id =
      CASE WHEN wanted.value GLOB 'project:*' THEN substr(wanted.value, 9) ELSE u.project_id END
    JOIN organisation o ON o.deleted_at IS NULL AND o.id =
      CASE WHEN wanted.value GLOB 'org:*' THEN substr(wanted.value, 5) ELSE p.organisation_id END
  `.pipe(Rows.all(LocatedRow));
  for (const row of rows) {
    const path = row.path.filter((name) => name !== null);
    found.set(row.scope, { place: placeOf(row), path });
  }
  return found;
});

interface VolumePlace {
  readonly project: Ids.ProjectId;
  readonly mounters: ReadonlyArray<Access.Scope>;
}

/** What `readKnown` found for many checks in one snapshot. What is gone is there as `undefined`. */
interface Known {
  readonly places: ReadonlyMap<string, Place | undefined>;
  readonly volumes: ReadonlyMap<string, VolumePlace | undefined>;
}

const KnownFacts = Context.Reference<Known>("alloco/access/KnownFacts", {
  defaultValue: () => ({ places: new Map(), volumes: new Map() }),
});

export const resolvePlaces = Effect.fnUntraced(function* (scopes: ReadonlyArray<string>) {
  const { places } = yield* KnownFacts;
  const found = yield* locate(scopes.filter((scope) => !places.has(scope)));
  const resolved = new Map<string, Place>();
  for (const scope of scopes) {
    const place = places.get(scope) ?? found.get(scope)?.place;
    if (place !== undefined) resolved.set(scope, place);
  }
  return resolved;
});

export const StoredPermissions = Schema.fromJsonString(Schema.Array(Access.Permission));

const GrantRow = Schema.Struct({ scope: Access.Scope, permissions: StoredPermissions });

const grantsIn = Effect.fn("PrincipalLoader.grantsIn")(function* <E, R>(
  statement: Effect.Effect<ReadonlyArray<unknown>, E, R>,
) {
  const held = yield* Rows.all(GrantRow)(statement);
  const places = yield* resolvePlaces(held.map((grant) => grant.scope));
  return held.flatMap((grant): PermissionRules.Holder => {
    const place = places.get(grant.scope);
    return place === undefined
      ? []
      : [{ place, permissions: Permissions.closed(grant.permissions) }];
  });
});

const memberGrants = (person: string) =>
  ReadSql.use((sql) =>
    grantsIn(sql`
      SELECT m.scope, r.permissions_json AS permissions FROM membership m
      JOIN role r ON r.id = m.role_id AND r.deleted_at IS NULL WHERE m.person_id = ${person}
    `),
  );

const tokenGrants = (token: Ids.TokenId) =>
  ReadSql.use((sql) =>
    grantsIn(sql`
      SELECT g.scope, coalesce(r.permissions_json, json_array(g.permission)) AS permissions
      FROM token_grant g LEFT JOIN role r ON r.id = g.role_id AND r.deleted_at IS NULL
      WHERE g.token_id = ${token} AND (r.id IS NOT NULL OR g.permission IS NOT NULL)
    `),
  );

const StandingRow = Schema.Struct({
  personId: Ids.PersonId,
  secretHash: Schema.String,
  expiresAt: Schema.NullOr(Schema.Int),
  lastUsedAt: Schema.NullOr(Schema.Int),
  followsOwner: Schema.BooleanFromBit,
  viewingPersonId: Schema.NullOr(Ids.PersonId),
  viewingUntil: Schema.NullOr(Schema.Int),
});

/** The credential's row while it is unrevoked and unexpired, and its person active. */
export const standing = ({ id, kind }: Principal, now: number) =>
  ReadSql.use((sql) => {
    const own =
      kind === "session"
        ? sql`c.last_seen_at AS lastUsedAt, 0 AS followsOwner, c.viewing_person_id AS viewingPersonId,
            c.viewing_until AS viewingUntil FROM session c`
        : sql`c.last_used_at AS lastUsedAt, c.follows_owner AS followsOwner, NULL AS viewingPersonId, NULL AS viewingUntil
            FROM token c`;
    return sql`
      SELECT c.person_id AS personId, c.secret_hash AS secretHash, c.expires_at AS expiresAt, ${own}
      JOIN person p ON p.id = c.person_id AND p.deactivated_at IS NULL AND p.disabled_at IS NULL
      WHERE c.id = ${id} AND c.revoked_at IS NULL AND (c.expires_at IS NULL OR c.expires_at > ${now})
    `;
  }).pipe(Rows.oneOption(StandingRow), Effect.map(Option.getOrUndefined));

/** What an active person holds; `undefined` for one who is gone or disabled. */
export const loadPerson = Effect.fn("PrincipalLoader.loadPerson")(function* (id: Ids.PersonId) {
  const sql = yield* ReadSql;
  const active = yield* sql`
    SELECT id FROM person WHERE id = ${id} AND deactivated_at IS NULL AND disabled_at IS NULL
  `.pipe(Rows.ids);
  return active.length === 0 ? undefined : yield* memberGrants(id);
});

export const personSubject = (holder: PermissionRules.Holder): PermissionRules.Subject => ({
  kind: "person",
  own: holder,
  owner: holder,
});

/**
 * The view a session has open, while it may: before its hour is up, of a person still active, whom
 * its own person still covers whole. Past any of these the session is its own again.
 */
const openView = Effect.fn("PrincipalLoader.openView")(function* (
  { viewingPersonId, viewingUntil }: typeof StandingRow.Type,
  own: PermissionRules.Holder,
  now: number,
) {
  if (viewingPersonId === null || viewingUntil === null || viewingUntil <= now) return undefined;
  const letIn = yield* loadPerson(viewingPersonId);
  if (letIn === undefined) return undefined;
  const { status } = PermissionRules.decide(personSubject(own), "person.view", { letIn });
  return status === "allow"
    ? { personId: viewingPersonId, until: viewingUntil, holder: letIn }
    : undefined;
});

export const loadSubject = Effect.fn("PrincipalLoader.loadSubject")(function* (
  principal: Principal,
  now: number,
) {
  const row = yield* standing(principal, now);
  if (row === undefined) return yield* Unauthenticated.make({});
  const { expiresAt, personId } = row;
  const owner = yield* memberGrants(personId);
  if (principal.kind === "token") {
    const own = row.followsOwner ? owner : yield* tokenGrants(principal.id);
    const token: Loaded = {
      actor: { kind: "token", tokenId: principal.id, personId },
      subject: { kind: "token", own, owner },
      expiresAt,
      viewing: null,
    };
    return token;
  }
  const view = yield* openView(row, owner, now);
  const person: Loaded = {
    actor: { kind: "person", personId: view?.personId ?? personId, sessionId: principal.id },
    subject: personSubject(view?.holder ?? owner),
    expiresAt: view === undefined ? expiresAt : Math.min(view.until, expiresAt ?? view.until),
    viewing: view === undefined ? null : { by: personId, until: view.until },
  };
  return person;
});

export const isBuiltIn = (role: Ids.RoleId) => Access.BUILT_IN_ROLES.some(({ id }) => id === role);

const RoleRow = Schema.Struct({ org: Schema.NullOr(Ids.OrgId), permissions: StoredPermissions });

interface StoredRole {
  readonly org: Ids.OrgId | null;
  readonly builtIn: boolean;
  readonly permissions: ReadonlySet<Access.Permission>;
}

const roleOf = Effect.fn("PrincipalLoader.roleOf")(function* (id: Ids.RoleId) {
  const sql = yield* ReadSql;
  const [row] = yield* sql`
    SELECT organisation_id AS org, permissions_json AS permissions FROM role
    WHERE id = ${id} AND deleted_at IS NULL
  `.pipe(Rows.all(RoleRow));
  if (row === undefined) return undefined;
  const permissions = Permissions.closed(row.permissions);
  const role: StoredRole = { org: row.org, builtIn: isBuiltIn(id), permissions };
  return role;
});

const RoleHolderRow = Schema.Struct({
  roleId: Ids.RoleId,
  scope: Access.Scope,
  /** An invite to several places holds a role on each, and counts once. */
  counts: Schema.BooleanFromBit,
});

/** Everything that holds a role now: members, active tokens and pending invites. */
export const roleHolders = (now: number) =>
  ReadSql.use(
    (sql) => sql`
      WITH pending AS (
        SELECT role_id, scope, additional_scopes_json FROM invite
        WHERE used_at IS NULL AND withdrawn_at IS NULL AND expires_at > ${now}
      )
      SELECT role_id AS roleId, scope, 1 AS counts FROM membership
      UNION ALL
      SELECT g.role_id, g.scope, 1 FROM token_grant g
      JOIN token t ON t.id = g.token_id AND t.revoked_at IS NULL
        AND (t.expires_at IS NULL OR t.expires_at > ${now})
      WHERE g.role_id IS NOT NULL
      UNION ALL
      SELECT role_id, scope, 1 FROM pending
      UNION ALL
      SELECT role_id, also.value, 0 FROM pending, json_each(additional_scopes_json) also
    `,
  ).pipe(Rows.all(RoleHolderRow));

const NamedRow = Schema.Struct({
  scope: Access.Scope,
  role: Schema.NullOr(Ids.RoleId),
  also: Schema.fromJsonString(Schema.Array(Access.Scope)),
  /** The organisation that receives a share. */
  receiver: Schema.NullOr(Access.Scope),
  volume: Schema.NullOr(Ids.VolumeId),
});

const membership = (sql: Query, id: string) => sql`
  SELECT scope, role_id AS role, '[]' AS also, NULL AS receiver, NULL AS volume
  FROM membership WHERE id = ${id}`;

/** A backup is reached through its volume while that lives, and through its project after. */
const backup = (sql: Query, id: string) => sql`
  SELECT 'project:' || b.project_id AS scope, NULL AS role, '[]' AS also, NULL AS receiver,
    v.id AS volume
  FROM backup b LEFT JOIN volume v ON v.id = b.volume_id AND v.deleted_at IS NULL
  WHERE b.id = ${id}`;

/** Where the row lies that an action names by its ID alone. */
const NAMED_ROWS: Partial<
  Record<Access.Action, (sql: Query, id: string) => Statement.Statement<object>>
> = {
  "member.update": membership,
  "member.remove": membership,
  "invite.withdraw": (sql, id) => sql`
    SELECT scope, role_id AS role, additional_scopes_json AS also, NULL AS receiver, NULL AS volume
    FROM invite WHERE id = ${id} AND used_at IS NULL AND withdrawn_at IS NULL`,
  "share.revoke": (sql, id) => sql`
    SELECT scope, NULL AS role, '[]' AS also, 'org:' || receiving_organisation_id AS receiver,
      NULL AS volume
    FROM share WHERE id = ${id} AND revoked_at IS NULL`,
  "backup.list": backup,
  "backup.delete": backup,
  "backup.download": backup,
};

const VolumeRow = Schema.Struct({ id: Ids.VolumeId, project: Ids.ProjectId });

const selectVolumeProjects = (volumes: ReadonlyArray<Ids.VolumeId>) =>
  ReadSql.use(
    (sql) => sql`
      SELECT id, project_id AS project FROM volume
      WHERE ${sql.in("id", volumes)} AND deleted_at IS NULL
    `,
  ).pipe(Rows.all(VolumeRow));

/** The one place the targets name; `null` when they name none that exists, or several. */
const targetScope = Effect.fn("PrincipalLoader.targetScope")(function* (targets: Access.Targets) {
  const { org, project, scope, unit, volume } = targets;
  const scopes: Array<Access.Scope> = [];
  if (scope !== undefined) scopes.push(scope);
  if (org !== undefined) scopes.push(Access.orgScope(org));
  if (project !== undefined) scopes.push(Access.projectScope(project));
  if (unit !== undefined) scopes.push(Access.unitScope(unit));
  if (volume !== undefined) {
    const { volumes } = yield* KnownFacts;
    const [found] = volumes.has(volume)
      ? [volumes.get(volume)]
      : yield* selectVolumeProjects([volume]);
    if (found === undefined) return null;
    scopes.push(Access.projectScope(found.project));
  }
  const [only, ...others] = Arr.dedupe(scopes);
  return others.length > 0 ? null : only;
});

/** Permissions given or taken on a scope, with the role they come in, if any. */
interface Wanted {
  readonly scope: Access.Scope;
  readonly role?: StoredRole;
  readonly permissions: ReadonlySet<Access.Permission>;
}

const holdsOfNode = (permissions: ReadonlySet<Access.Permission>) =>
  [...permissions].some((id) => Permissions.NODE_ONLY.has(id));

/**
 * On the node: the built-in roles and the node's own. Inside an organisation: its own, and the
 * built-in ones that hold nothing of the node.
 */
const fits = ({ permissions, role }: Omit<Wanted, "scope">, place: Place) => {
  if (role === undefined) return place.kind === "node" || !holdsOfNode(permissions);
  if (place.kind === "node") return role.org === null;
  if (role.org !== null) return role.org === place.org;
  return role.builtIn && !holdsOfNode(role.permissions);
};

const StoredGrantRow = Schema.Struct({
  scope: Access.Scope,
  roleId: Schema.NullOr(Ids.RoleId),
  permission: Schema.NullOr(Access.Permission),
});

/**
 * The grants of `asked` that `token` does not hold yet. What it keeps hands nothing out, though
 * its place may be gone, or beyond what the owner holds now.
 */
const newTo = Effect.fn("PrincipalLoader.newTo")(function* (
  token: string,
  asked: ReadonlyArray<Access.TokenGrant>,
) {
  const sql = yield* ReadSql;
  const stored = yield* sql`
    SELECT scope, role_id AS roleId, permission FROM token_grant WHERE token_id = ${token}
  `.pipe(Rows.all(StoredGrantRow));
  return asked.filter(
    (grant) =>
      !stored.some(
        (row) =>
          row.scope === grant.scope &&
          ("roleId" in grant ? row.roleId === grant.roleId : row.permission === grant.permission),
      ),
  );
});

/** The token grants as what they give; `undefined` when one names a role that is gone. */
const grantsWanted = Effect.fn("PrincipalLoader.grantsWanted")(function* (
  grants: ReadonlyArray<Access.TokenGrant>,
) {
  const wanted: Array<Wanted> = [];
  for (const grant of grants) {
    if ("permission" in grant) {
      wanted.push({ scope: grant.scope, permissions: Permissions.closed([grant.permission]) });
      continue;
    }
    const role = yield* roleOf(grant.roleId);
    if (role === undefined) return undefined;
    wanted.push({ scope: grant.scope, role, permissions: role.permissions });
  }
  return wanted;
});

/** What an edit gives to and takes from everyone who holds `role`, wherever they hold it. */
const roleEdit = Effect.fn("PrincipalLoader.roleEdit")(function* (
  roleId: Ids.RoleId,
  role: StoredRole,
  asked: ReadonlySet<Access.Permission>,
  now: number,
) {
  const holders = (yield* roleHolders(now)).filter((holder) => holder.roleId === roleId);
  const scopes = Arr.dedupe(holders.map((holder) => holder.scope));
  // An edit that adds or removes nothing asks nothing, not even the floor.
  const across = (permissions: ReadonlySet<Access.Permission>): ReadonlyArray<Wanted> =>
    permissions.size === 0 ? [] : scopes.map((scope) => ({ scope, role, permissions }));
  return {
    handed: across(asked.difference(role.permissions)),
    taken: across(role.permissions.difference(asked)),
  };
});

const present = (places: ReadonlyMap<string, Place>, scopes: ReadonlyArray<string>) =>
  scopes.flatMap((scope) => places.get(scope) ?? []);

/** `wanted` where it lands, but for what no longer fits there and so gives nothing. */
const held = (
  places: ReadonlyMap<string, Place>,
  wanted: ReadonlyArray<Wanted>,
): PermissionRules.Holder =>
  wanted.flatMap((grant) => {
    const place = places.get(grant.scope);
    return place === undefined || !fits(grant, place)
      ? []
      : [{ place, permissions: grant.permissions }];
  });

const MounterRow = Schema.Struct({ volumeId: Ids.VolumeId, unitId: Ids.UnitId });

/** The servers that mount each of `volumes`, but for a volume that is gone. */
export const selectMounters = (volumes: ReadonlyArray<Ids.VolumeId>) =>
  ReadSql.use(
    (sql) => sql`
      SELECT m.volume_id AS volumeId, m.unit_id AS unitId
      FROM mount m JOIN volume v ON v.id = m.volume_id AND v.deleted_at IS NULL
      WHERE ${sql.in("m.volume_id", volumes)}
    `,
  ).pipe(
    Rows.all(MounterRow),
    Effect.map((rows) => {
      const mounters = Arr.groupBy(rows, ({ volumeId }) => volumeId);
      return (volume: Ids.VolumeId): ReadonlyArray<typeof MounterRow.Type> =>
        mounters[volume] ?? [];
    }),
  );

const scopesOf = (mounters: ReadonlyArray<typeof MounterRow.Type>) =>
  mounters.map(({ unitId }) => Access.unitScope(unitId));

const mountersOf = Effect.fnUntraced(function* (volume: Ids.VolumeId) {
  const { volumes } = yield* KnownFacts;
  const known = volumes.get(volume);
  if (known !== undefined) return known.mounters;
  const mountersAt = yield* selectMounters([volume]);
  return scopesOf(mountersAt(volume));
});

const scopesNamed = ({ org, project, scope, unit }: Access.Targets): ReadonlyArray<string> => [
  ...(scope === undefined ? [] : [scope]),
  ...(org === undefined ? [] : [Access.orgScope(org)]),
  ...(project === undefined ? [] : [Access.projectScope(project)]),
  ...(unit === undefined ? [] : [Access.unitScope(unit)]),
];

/** Reads together where the targets of `checks` are, for deciding them in this same snapshot. */
export const readKnown = Effect.fn("PrincipalLoader.readKnown")(function* (
  checks: ReadonlyArray<Access.Check>,
) {
  const ids = Arr.dedupe(checks.flatMap(({ targets: { volume } }) => volume ?? []));
  const live = ids.length === 0 ? [] : yield* selectVolumeProjects(ids);
  const projects = new Map(Arr.map(live, ({ id, project }) => [id, project]));
  const mountersAt = ids.length === 0 ? () => [] : yield* selectMounters(ids);
  const volumes = new Map(
    ids.map((id) => {
      const project = projects.get(id);
      return [
        id,
        project === undefined ? undefined : { project, mounters: scopesOf(mountersAt(id)) },
      ];
    }),
  );
  const scopes = Arr.dedupe([
    ...checks.flatMap(({ targets }) => scopesNamed(targets)),
    ...[...volumes.values()].flatMap((volume) =>
      volume === undefined ? [] : [Access.projectScope(volume.project), ...volume.mounters],
    ),
  ]);
  const found = yield* locate(scopes);
  const known: Known = {
    volumes,
    places: new Map(scopes.map((scope) => [scope, found.get(scope)?.place])),
  };
  return Effect.provideService(KnownFacts, known);
});

const runsRecipesOnly = (place: Place | undefined) =>
  ReadSql.use(
    (sql) => sql`
      SELECT count(*) AS count FROM organisation
      WHERE recipes_only = 1
        AND id = ${place === undefined || place.kind === "node" ? null : place.org}`,
  ).pipe(
    Rows.count,
    Effect.map((count) => count > 0),
  );

/** Whether `token` is `person`'s and unrevoked; also unexpired when it must be `live`. */
const ownsToken = (person: Ids.PersonId, token: string, now: number, live: boolean) =>
  ReadSql.use(
    (sql) => sql`
      SELECT count(*) AS count FROM token
      WHERE id = ${token} AND person_id = ${person} AND revoked_at IS NULL
        AND (${live ? 0 : 1} = 1 OR expires_at IS NULL OR expires_at > ${now})
    `,
  ).pipe(
    Rows.count,
    Effect.map((count) => count > 0),
  );

/** Where the call lands and the row it names; `undefined` when that is missing or disagrees. */
const landingOf = Effect.fn("PrincipalLoader.landingOf")(function* (
  { action, targets }: Access.Check,
  caller: Ids.PersonId,
  now: number,
) {
  const { origin, resource } = targets;
  const live = action === "token.update";
  if (live || action === "token.revoke") {
    if (resource === undefined || !(yield* ownsToken(caller, resource, now, live))) {
      return undefined;
    }
  }
  const explicit = yield* targetScope(targets);
  if (explicit === null) return undefined;
  const find = NAMED_ROWS[action];
  if (resource === undefined || find === undefined) return { scope: explicit, also: [] };
  const sql = yield* ReadSql;
  const [row] = yield* find(sql, resource).pipe(Rows.all(NamedRow));
  if (row === undefined) return undefined;
  // A move names where the membership goes; anything else, where the row is.
  const isMove = action === "member.update";
  const named = isMove ? origin : explicit;
  if (named !== undefined && named !== row.scope && named !== row.receiver) return undefined;
  return isMove
    ? { row, scope: explicit ?? row.scope, also: [row.scope] }
    : { row, scope: row.scope, also: row.also };
});

/** What the call hands out and takes back; `undefined` when a role it names is gone. */
const exchangeOf = Effect.fn("PrincipalLoader.exchangeOf")(function* (
  { action, targets }: Access.Check,
  {
    row,
    scope,
  }: { readonly row?: typeof NamedRow.Type; readonly scope?: Access.Scope | undefined },
  role: StoredRole | undefined,
  now: number,
) {
  if (action === "role.update" && targets.role !== undefined && role !== undefined) {
    return yield* roleEdit(targets.role, role, Permissions.closed(targets.permissions ?? []), now);
  }
  const { grants, resource } = targets;
  if (grants !== undefined) {
    const isEdit = action === "token.update" && resource !== undefined;
    const handed = yield* grantsWanted(isEdit ? yield* newTo(resource, grants) : grants);
    return handed === undefined ? undefined : { handed, taken: [] };
  }
  const whole = (given: StoredRole, on: Access.Scope): Wanted => ({
    scope: on,
    role: given,
    permissions: given.permissions,
  });
  const lost = row === undefined || row.role === null ? undefined : yield* roleOf(row.role);
  return {
    handed: role === undefined || scope === undefined ? [] : [whole(role, scope)],
    taken:
      row === undefined || lost === undefined
        ? []
        : [row.scope, ...row.also].map((on) => whole(lost, on)),
  };
});

/** What the call is about; `undefined` when something it names does not exist. */
export const resolveFacts = Effect.fn("PrincipalLoader.resolveFacts")(function* (
  check: Access.Check,
  caller: Ids.PersonId,
  now: number,
) {
  const { action, targets } = check;
  const rule = Actions.ruleOf(action);
  const landing = yield* landingOf(check, caller, now);
  if (landing === undefined) return undefined;
  const { also, row, scope } = landing;

  const roleId = targets.role ?? (action === "member.update" ? row?.role : null) ?? null;
  const role = roleId === null ? undefined : yield* roleOf(roleId);
  if (roleId !== null && role === undefined) return undefined;
  const exchange = yield* exchangeOf(check, landing, role, now);
  if (exchange === undefined) return undefined;
  const { handed, taken } = exchange;

  const volume = row?.volume ?? targets.volume;
  const mounters = volume === undefined ? [] : yield* mountersOf(volume);
  const receiver = row?.receiver ?? undefined;
  const places = yield* resolvePlaces([
    ...Arr.map([...handed, ...taken], (grant) => grant.scope),
    ...also,
    ...mounters,
    ...[scope, receiver].filter((each) => each !== undefined),
  ]);
  const place = scope === undefined ? undefined : places.get(scope);
  const alt = receiver === undefined ? undefined : places.get(receiver);
  const isGone = scope !== undefined && place === undefined && alt === undefined;
  if (isGone || also.some((each) => !places.has(each))) return undefined;
  if (role !== undefined && place !== undefined && !fits({ ...role, role }, place)) {
    return undefined;
  }
  const given = held(places, handed);
  // A role is edited though somewhere that holds it is gone; nothing new is given there.
  if (action !== "role.update" && given.length < handed.length) return undefined;

  const facts: PermissionRules.Facts = {
    place,
    also: present(places, also),
    alt,
    mounters: present(places, mounters),
    handed: given,
    taken: held(places, taken),
    letIn: rule.ceiling === "account" ? yield* memberGrants(targets.resource ?? "") : [],
    recipesOnly: rule.custom === true && (yield* runsRecipesOnly(place)),
  };
  return facts;
});
