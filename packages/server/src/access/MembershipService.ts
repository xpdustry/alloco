import { Access, Ids, Permissions } from "@alloco/contract";
import { resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { type Statement } from "effect/sql";

import type { CommitFailure } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { type StoreFailure, NotFound, Conflict } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { type Forbidden, InviteInvalid } from "./AccessErrors.ts";
import { append } from "./AccessHistory.ts";
import * as Policy from "./AccessPolicy.ts";
import type { ActionTargets } from "./ActionTargets.ts";
import {
  type Authorized,
  Authorizer,
  type ReadFailure,
  rightsChanged,
  type RunFailure,
  type Seen,
} from "./Authorizer.ts";
import * as Credentials from "./CredentialSecrets.ts";
import * as NodeAdmins from "./NodeAdmins.ts";
import * as Users from "./PeopleService.ts";
import * as PermissionRules from "./PermissionRules.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";
import { type Place, touches } from "./ResolvedScopes.ts";
import * as Roles from "./RoleService.ts";

type Account =
  | { readonly kind: "existing"; readonly principal: PrincipalLoader.Principal }
  | {
      readonly kind: "new";
      readonly username: string;
      readonly password: Redacted.Redacted<string>;
    };

type Listed = Omit<typeof Access.MembershipList.Type, "cursor">;

interface Shape {
  /**
   * Lists memberships whose scope covers, matches, or lies inside `scope`. Those held on the node
   * are the node's to list, so an organisation's list does not include them. The roles they hold come
   * with them, so whoever reads one project's members knows what each holds there without reading
   * the organisation's roles.
   */
  readonly list: (
    principal: PrincipalLoader.Principal,
    scope: Access.Scope,
  ) => Effect.Effect<Seen<Listed>, ReadFailure<Forbidden | NotFound>>;
  /** Returns one membership if the caller owns it or can list members on its scope. */
  readonly get: (
    principal: PrincipalLoader.Principal,
    membership: Ids.MembershipId,
  ) => Effect.Effect<Seen<Access.Membership>, ReadFailure<Forbidden | NotFound>>;
  /**
   * Grants a role on `scope`, the node included; enforces the grant ceiling against the caller's
   * own rights there.
   */
  readonly grant: (
    principal: PrincipalLoader.Principal,
    input: {
      readonly person: Ids.PersonId;
      readonly scope: Access.Scope;
      readonly role: Ids.RoleId;
    },
  ) => Effect.Effect<Access.Membership, RunFailure<Conflict | NotFound>>;
  /**
   * Updates a membership's role and/or scope; enforces the grant ceiling on the destination scope.
   * Refused as `last_node_admin` when it would leave the node with no admin, as `remove` is.
   */
  readonly update: (
    principal: PrincipalLoader.Principal,
    membership: Ids.MembershipId,
    change: { readonly scope?: Access.Scope | undefined; readonly role?: Ids.RoleId | undefined },
  ) => Effect.Effect<Access.Membership, RunFailure<Conflict | NotFound>>;
  readonly remove: (
    principal: PrincipalLoader.Principal,
    membership: Ids.MembershipId,
  ) => Effect.Effect<void, RunFailure<Conflict | NotFound>>;
  /** Lists the invites to places inside an organisation, or those to the node itself. */
  readonly invites: (
    principal: PrincipalLoader.Principal,
    home: Roles.Home,
  ) => Effect.Effect<Seen<ReadonlyArray<Access.Invite>>, ReadFailure<Forbidden | NotFound>>;
  /**
   * Creates a single-use invite link valid for seven days, to one or more places inside an
   * organisation or to the node itself; enforces the grant ceiling on each as `grant` does.
   */
  readonly createInvite: (
    principal: PrincipalLoader.Principal,
    input: {
      readonly scope: Access.Scope;
      /** Further projects and servers of the same organisation, as `Access.InviteCreate` has them. */
      readonly additionalScopes?: ReadonlyArray<Access.Scope> | undefined;
      readonly role: Ids.RoleId;
    },
  ) => Effect.Effect<Access.InviteCreated, RunFailure<NotFound>>;
  readonly previewInvite: (
    code: Redacted.Redacted<string>,
  ) => Effect.Effect<Access.InvitePreview, InviteInvalid | StoreFailure>;
  /**
   * Accepts an invite for an existing session or creates a new account, joining every place it
   * names or none, and returns the membership on its first. Refused as
   * `last_node_admin` when the role it brings replaces the one the node's last admin held there.
   */
  readonly acceptInvite: (
    code: Redacted.Redacted<string>,
    account: Account,
  ) => Effect.Effect<
    Access.Membership,
    RunFailure<InviteInvalid | Conflict | NotFound> | CommitFailure
  >;
  readonly withdrawInvite: (
    principal: PrincipalLoader.Principal,
    invite: Ids.InviteId,
  ) => Effect.Effect<void, RunFailure<NotFound>>;
  /** Removes a used, withdrawn or expired invite from `home`. Refuses a pending one as `invite_pending`. */
  readonly removeInvite: (
    principal: PrincipalLoader.Principal,
    home: Roles.Home,
    invite: Ids.InviteId,
  ) => Effect.Effect<void, RunFailure<Conflict | NotFound>>;
  /** Removes every used, withdrawn and expired invite from `home`. */
  readonly clearInvites: (
    principal: PrincipalLoader.Principal,
    home: Roles.Home,
  ) => Effect.Effect<Access.InvitesCleared, RunFailure>;
}

export class Memberships extends Context.Service<Memberships, Shape>()(
  "alloco/access/Memberships",
) {}

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const MembershipRow = Schema.Struct({
  id: Ids.MembershipId,
  role_id: Ids.RoleId,
  scope: Access.Scope,
  created_at: Schema.Int,
  disabled_at: Schema.NullOr(Schema.Int),
  ...Users.PersonRow.fields,
});
const HeldRow = Schema.Struct({ scope: Access.Scope, role_id: Ids.RoleId });
const ListedRoleRow = Schema.Struct({
  id: Ids.RoleId,
  name: Schema.String,
  ...PrincipalLoader.PERMISSION_COLUMNS,
});
const ScopesJson = Schema.fromJsonString(Schema.Array(Access.Scope));
const encodeScopes = Schema.encodeEffect(ScopesJson);
const InviteRow = Schema.Struct({
  id: Ids.InviteId,
  organisation_id: Schema.NullOr(Ids.OrgId),
  role_id: Ids.RoleId,
  scope: Access.Scope,
  additional_scopes_json: ScopesJson,
  created_by_person_id: Ids.PersonId,
  created_at: Schema.Int,
  expires_at: Schema.Int,
  used_at: Schema.NullOr(Schema.Int),
  used_by_person_id: Schema.NullOr(Ids.PersonId),
  withdrawn_at: Schema.NullOr(Schema.Int),
});
const OfferRow = Schema.Struct({
  code_hash: Schema.String,
  organisation_id: Schema.NullOr(Ids.OrgId),
  role_id: Ids.RoleId,
  scope: Access.Scope,
  additional_scopes_json: ScopesJson,
  created_by_person_id: Ids.PersonId,
  expires_at: Schema.Int,
  organisation_name: Schema.NullOr(Schema.String),
  role_name: Schema.String,
  ...PrincipalLoader.PERMISSION_COLUMNS,
});
const NamePathRow = Schema.Struct({
  scope: Access.Scope,
  org_name: Schema.NullOr(Schema.String),
  project_name: Schema.NullOr(Schema.String),
  unit_name: Schema.NullOr(Schema.String),
});
const RemovedMembershipRow = Schema.Struct({
  role_id: Ids.RoleId,
  id: Ids.MembershipId,
  person_id: Ids.PersonId,
  scope: Access.Scope,
});
const MembershipIdRow = Schema.Struct({ id: Ids.MembershipId, person_id: Ids.PersonId });
const isInviteId = Schema.is(Ids.InviteId);

const membershipOf = (row: typeof MembershipRow.Type): Access.Membership => ({
  id: row.id,
  person: { ...Users.summaryOf(row), disabled: row.disabled_at !== null },
  roleId: row.role_id,
  scope: row.scope,
  createdAt: DateTime.makeUnsafe(row.created_at),
});

const fetch = (where: (sql: Query) => Statement.Fragment) =>
  ReadSql.use(
    (sql) => sql`
      SELECT m.id, m.role_id, m.scope, m.created_at, p.id AS person_id, p.username, p.disabled_at
      FROM membership m JOIN person p ON p.id = m.person_id
      WHERE ${where(sql)} ORDER BY p.username, m.scope
    `,
  ).pipe(Rows.all(MembershipRow), Effect.map(Arr.map(membershipOf)));

const fetchOne = (membership: Ids.MembershipId) =>
  Effect.flatMap(
    fetch((sql) => sql`m.id = ${membership}`),
    Rows.firstOr(() => NotFound.make({ resource: membership })),
  );

/** The live roles among `ids`, as a list of members names them. */
const rolesOf = (ids: ReadonlyArray<Ids.RoleId>) =>
  ids.length === 0
    ? Effect.succeed([])
    : ReadSql.use(
        (sql) => sql`
          SELECT id, name, permissions_json FROM role
          WHERE ${sql.in("id", ids)} AND deleted_at IS NULL
          ORDER BY created_at, id
        `,
      ).pipe(
        Rows.all(ListedRoleRow),
        Effect.map(
          Arr.map((row): Access.MembershipRole => ({
            id: row.id,
            name: row.name,
            permissions: Permissions.sorted(PrincipalLoader.permissionsOf(row)),
            builtIn: PrincipalLoader.isBuiltIn(row.id),
          })),
        ),
      );

/** Upserts a membership; each person holds at most one role per scope. */
export const put = Effect.fn("Memberships.put")(function* (held: {
  readonly person: Ids.PersonId;
  readonly role: Ids.RoleId;
  readonly scope: Access.Scope;
  readonly now: number;
}) {
  const sql = yield* WriteSql;
  const id = yield* Ids.make("mem");
  const row = yield* sql`
    INSERT INTO membership (id, person_id, role_id, scope, created_at)
    VALUES (${id}, ${held.person}, ${held.role}, ${held.scope}, ${held.now})
    ON CONFLICT (person_id, scope) DO UPDATE SET role_id = excluded.role_id
    RETURNING id, person_id
  `.pipe(Rows.one(MembershipIdRow));
  return row.id;
});

const stateOf = (
  row: {
    readonly used_at: number | null;
    readonly withdrawn_at: number | null;
    readonly expires_at: number;
  },
  now: number,
): Access.Invite["state"] => {
  if (row.used_at !== null) return "used";
  if (row.withdrawn_at !== null) return "withdrawn";
  return row.expires_at <= now ? "expired" : "pending";
};

/** Left out of the wire when an invite joins one place, as it was before one could join more. */
const additionalOf = (scopes: ReadonlyArray<Access.Scope>) =>
  scopes.length === 0 ? {} : { additionalScopes: scopes };

const inviteOf = (row: typeof InviteRow.Type, now: number): Access.Invite => ({
  id: row.id,
  organisationId: row.organisation_id,
  roleId: row.role_id,
  scope: row.scope,
  ...additionalOf(row.additional_scopes_json),
  createdBy: row.created_by_person_id,
  createdAt: DateTime.makeUnsafe(row.created_at),
  expiresAt: DateTime.makeUnsafe(row.expires_at),
  state: stateOf(row, now),
  usedBy: row.used_by_person_id,
});

/** The organisation `place` is in; `null` for the node, and for a place that is gone. */
const orgOf = (place: Place | undefined) =>
  place === undefined || place.kind === "node" ? null : place.org;

const INVITE_COLUMNS = `id, organisation_id, role_id, scope, additional_scopes_json,
  created_by_person_id, created_at, expires_at, used_at, used_by_person_id, withdrawn_at`;

const heldIn = (sql: Query, home: Roles.Home) =>
  home === Access.NODE_SCOPE ? sql`organisation_id IS NULL` : sql`organisation_id = ${home}`;

const homeScopeOf = (home: Roles.Home): Access.Scope =>
  home === Access.NODE_SCOPE ? Access.NODE_SCOPE : Access.orgScope(home);

const finished = (sql: Query, now: number) =>
  sql`(used_at IS NOT NULL OR withdrawn_at IS NOT NULL OR expires_at <= ${now})`;

const offer = (invite: string, now: number) =>
  ReadSql.use(
    (sql) => sql`
      SELECT i.code_hash, i.organisation_id, i.role_id, i.scope, i.additional_scopes_json,
        i.created_by_person_id, i.expires_at, o.name AS organisation_name, r.name AS role_name,
        r.permissions_json
      FROM invite i
      LEFT JOIN organisation o ON o.id = i.organisation_id AND o.deleted_at IS NULL
      JOIN role r ON r.id = i.role_id AND r.deleted_at IS NULL
      WHERE i.id = ${invite} AND i.used_at IS NULL AND i.withdrawn_at IS NULL
        AND i.expires_at > ${now} AND (i.scope = ${Access.NODE_SCOPE} OR o.id IS NOT NULL)
    `,
  ).pipe(Rows.oneOption(OfferRow), Effect.map(Option.getOrUndefined));

/**
 * The names of each scope and of what holds it, from its organisation in, `null` for a place that
 * is gone; the node has none.
 */
const namePaths = Effect.fn("Memberships.namePaths")(function* (
  scopes: ReadonlyArray<Access.Scope>,
) {
  const sql = yield* ReadSql;
  const wanted = yield* Effect.orDie(encodeScopes(scopes));
  const rows = yield* sql`
    SELECT wanted.value AS scope, o.name AS org_name, p.name AS project_name, u.name AS unit_name
    FROM json_each(${wanted}) AS wanted
    LEFT JOIN unit u
      ON wanted.value GLOB 'unit:*' AND u.id = substr(wanted.value, 6) AND u.deleted_at IS NULL
    LEFT JOIN project p ON p.deleted_at IS NULL AND p.id =
      CASE WHEN wanted.value GLOB 'project:*' THEN substr(wanted.value, 9) ELSE u.project_id END
    LEFT JOIN organisation o ON o.deleted_at IS NULL AND o.id =
      CASE WHEN wanted.value GLOB 'org:*' THEN substr(wanted.value, 5) ELSE p.organisation_id END
    ORDER BY wanted.key
  `.pipe(Rows.all(NamePathRow));
  return Arr.map(rows, (row): ReadonlyArray<string> | null => {
    if (row.scope === Access.NODE_SCOPE) return [];
    const depth = row.scope.startsWith("org:") ? 1 : row.scope.startsWith("project:") ? 2 : 3;
    const path = [row.org_name, row.project_name, row.unit_name].slice(0, depth);
    return path.every((name) => name !== null) ? path : null;
  });
});

/** The human path of each scope in order, `null` for the node and for a place that is gone. */
const scopeNames = (scopes: ReadonlyArray<Access.Scope>) =>
  Effect.map(
    namePaths(scopes),
    Arr.map((path) => (path === null || path.length === 0 ? null : path.join(" / "))),
  );

const RoleName = Schema.Struct({ name: Schema.String });

const homeOfScope = Effect.fn("Memberships.homeOfScope")(function* (scope: Access.Scope) {
  const places = yield* PrincipalLoader.resolvePlaces([scope]);
  const place = places.get(scope);
  if (place === undefined) return yield* Effect.die("Missing membership scope during commit");
  return place.kind === "node" ? Access.NODE_SCOPE : place.org;
});

/** Invitations share one home. A move records each side separately so another organisation's
 * server names never appear in the old organisation's history. */
const record = Effect.fn("Memberships.record")(function* (change: {
  readonly actor: Access.Actor;
  readonly home?: Roles.Home;
  readonly role: Ids.RoleId;
  readonly scope: Access.Scope;
  readonly additional?: ReadonlyArray<Access.Scope>;
  readonly subject:
    | {
        readonly verb:
          | "access.invite.created"
          | "access.invite.accepted"
          | "access.invite.withdrawn"
          | "access.invite.removed";
        readonly inviteId: Ids.InviteId;
      }
    | {
        readonly verb: "access.member.granted" | "access.member.removed" | "access.member.updated";
        readonly personId: Ids.PersonId;
        readonly previousRoleId?: Ids.RoleId;
      };
}) {
  const sql = yield* ReadSql;
  const {
    actor,
    role,
    scope,
    additional = [],
    subject: { verb, ...target },
  } = change;
  const home = change.home ?? (yield* homeOfScope(scope));
  const { name } = yield* sql`SELECT name FROM role WHERE id = ${role}`.pipe(Rows.one(RoleName));
  const scopes = [scope, ...additional];
  const names = yield* scopeNames(scopes);
  const at = yield* Clock.currentTimeMillis;
  return yield* append({
    home,
    at,
    actor,
    verb,
    detail: {
      ...target,
      roleId: role,
      role: name,
      scopes: scopes.join(", "),
      places: names.map((value, i) => value ?? scopes[i]).join(", "),
    },
  });
});

const preview = Effect.fn("Memberships.preview")(function* (invite: string, now: number) {
  const row = yield* offer(invite, now);
  if (row === undefined) return undefined;
  const [scopeName = null, ...additionalScopeNames] = yield* scopeNames([
    row.scope,
    ...row.additional_scopes_json,
  ]);
  return { row, scopeName, additionalScopeNames };
});

/**
 * Emits `rights.changed` on every affected scope and, when node membership changes, on the
 * member's own person stream so their `me` and org streams invalidate immediately.
 */
const notifyRights = (
  scopes: ReadonlyArray<Access.Scope>,
  person: Ids.PersonId,
  resourceId: Ids.MembershipId,
) =>
  Effect.forEach(
    scopes.includes(Access.NODE_SCOPE) ? [...scopes, `person:${person}`] : scopes,
    (scope) => rightsChanged({ scope, resourceId }),
    { concurrency: 1 },
  );

/** A listed place as the list names it: where it sits and its names, or gone, with neither. */
const placeOf = (
  scope: Access.Scope,
  place: Place | undefined,
  path: ReadonlyArray<string> | null | undefined,
): Access.MembershipPlace =>
  place === undefined || path === null || path === undefined
    ? { scope, kind: Access.parseScope(scope).kind, orgId: null, projectId: null, path: null }
    : {
        scope,
        kind: place.kind,
        orgId: place.kind === "node" ? null : place.org,
        projectId: place.kind === "project" || place.kind === "unit" ? place.project : null,
        path,
      };

const ScopeRow = Schema.Struct({ scope: Access.Scope });

/**
 * Whether `viewer` could already find `person` through a read it is allowed: the people list, or
 * the member list of a place where one of their memberships shows. That list shows a membership at,
 * above or inside its place, so a list inside the membership's place shows it as well.
 */
const findable = Effect.fn("Memberships.findable")(function* (
  viewer: Policy.Viewer,
  person: Ids.PersonId,
) {
  const allows = (check: Policy.Check) =>
    Effect.map(viewer.decide(check), (decision) => decision.status === "allow");
  if (yield* allows({ action: "person.list", targets: {} })) return true;
  const sql = yield* ReadSql;
  // A list of the node's members is the people list, decided above.
  const held = yield* sql`
    SELECT scope FROM membership WHERE person_id = ${person} AND scope <> 'node'
  `.pipe(Rows.all(ScopeRow));
  const near: Array<Access.Scope> = [];
  for (const { scope } of held) {
    if ((yield* viewer.reach(scope)) !== "none") near.push(scope);
  }
  if (near.length === 0) return false;
  const places = Arr.map(near, Access.parseScope);
  const orgs = Arr.flatMap(places, (place) => (place.kind === "org" ? [place.id] : []));
  const projects = Arr.flatMap(places, (place) => (place.kind === "project" ? [place.id] : []));
  const inside = yield* sql`
    SELECT 'project:' || p.id AS scope FROM project p
    WHERE p.deleted_at IS NULL AND ${sql.in("p.organisation_id", orgs)}
    UNION
    SELECT 'unit:' || u.id AS scope FROM unit u JOIN project p ON p.id = u.project_id
    WHERE u.deleted_at IS NULL AND p.deleted_at IS NULL
      AND (${sql.in("p.organisation_id", orgs)} OR ${sql.in("p.id", projects)})
  `.pipe(Rows.all(ScopeRow));
  for (const scope of [...near, ...Arr.map(inside, (row) => row.scope)]) {
    if (yield* allows({ action: "member.list", targets: { scope } })) return true;
  }
  return false;
});

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const credentials = yield* Credentials.Credentials;

  const get: Shape["get"] = (principal, membership) =>
    authorizer.read(
      principal,
      Effect.fn("Memberships.get")(function* (viewer) {
        const found = yield* fetchOne(membership);
        if (!(viewer.actor.kind === "person" && found.person.id === viewer.actor.personId)) {
          yield* viewer.require("member.list", { scope: found.scope });
        }
        return found;
      }),
    );

  const list: Shape["list"] = (principal, scope) =>
    authorizer.read(
      principal,
      Effect.fn("Memberships.list")(function* (viewer) {
        yield* viewer.require("member.list", { scope });
        const all = yield* fetch((sql) => sql`1 = 1`);
        const places = yield* PrincipalLoader.resolvePlaces([
          scope,
          ...Arr.map(all, (membership) => membership.scope),
        ]);
        const target = places.get(scope);
        const listed = Arr.filter(all, (membership) => {
          const held = places.get(membership.scope);
          if (target === undefined || held === undefined) return false;
          return held.kind === "node" ? target.kind === "node" : touches(held, target);
        });
        const roles = yield* rolesOf(Arr.dedupe(Arr.map(listed, (each) => each.roleId)));
        const scopes = Arr.dedupe(Arr.map(listed, (each) => each.scope));
        const paths = yield* namePaths(scopes);
        return {
          memberships: listed,
          roles,
          places: Arr.map(scopes, (each, index) => placeOf(each, places.get(each), paths[index])),
        };
      }),
    );

  const grant: Shape["grant"] = (principal, input) =>
    authorizer.run(
      principal,
      "member.grant",
      { scope: input.scope, role: input.role, resource: input.person },
      Effect.fn("Memberships.grant")(function* (proof) {
        const sql = yield* ReadSql;
        const { resource: person, role, scope } = proof.targets;
        const now = yield* Clock.currentTimeMillis;
        yield* sql`SELECT id FROM person WHERE id = ${person} AND deactivated_at IS NULL`.pipe(
          Rows.orNotFound(person),
        );
        // A role given shows who holds it: an account the caller could not find is one that never
        // was, so it joins through an invite.
        const viewer = yield* Effect.flatMap(
          PrincipalLoader.loadSubject(principal, now),
          (loaded) => Policy.viewerOf(loaded, now),
        );
        if (!(yield* findable(viewer, person))) return yield* NotFound.make({ resource: person });
        const held = yield* sql`
          SELECT id FROM membership WHERE person_id = ${person} AND scope = ${scope}
        `.pipe(Rows.ids);
        if (held.length > 0) {
          return yield* Conflict.make({
            code: "already_exists",
            detail: `${`${person} on ${scope}`} already exists.`,
          });
        }
        const id = yield* put({ person, role, scope, now });
        const rights = yield* notifyRights([scope], person, id);
        const filed = yield* record({
          actor: PrincipalLoader.actorKey(proof.actor),
          role,
          scope,
          subject: { verb: "access.member.granted", personId: person },
        });
        return {
          result: yield* fetchOne(id),
          events: [...rights, filed],
        };
      }),
    );

  const move = Effect.fn("Memberships.move")(function* (
    proof: Authorized<"member.update", ActionTargets["member.update"]>,
  ) {
    const sql = yield* WriteSql;
    const { resource: membership } = proof.targets;
    const held = yield* sql`
      SELECT scope, role_id FROM membership WHERE id = ${membership}
    `.pipe(Rows.oneOr(HeldRow, () => NotFound.make({ resource: membership })));
    const scope = proof.targets.scope ?? held.scope;
    const role = proof.targets.role ?? held.role_id;
    const moved = yield* NodeAdmins.kept(
      sql`
        UPDATE membership SET scope = ${scope}, role_id = ${role}
        WHERE id = ${membership}
          AND NOT EXISTS (
            SELECT 1 FROM membership other
            WHERE other.person_id = membership.person_id AND other.scope = ${scope}
              AND other.id <> membership.id
          )
        RETURNING id, person_id
      `.pipe(Rows.oneOption(MembershipIdRow)),
    );
    if (Option.isNone(moved)) {
      return yield* Conflict.make({
        code: "already_exists",
        detail: `${`${membership} on ${scope}`} already exists.`,
      });
    }
    const rights = yield* notifyRights(
      held.scope === scope ? [scope] : [held.scope, scope],
      moved.value.person_id,
      membership,
    );
    const actor = PrincipalLoader.actorKey(proof.actor);
    const personId = moved.value.person_id;
    if (held.scope !== scope) {
      const removed = yield* record({
        actor,
        role: held.role_id,
        scope: held.scope,
        subject: { verb: "access.member.removed", personId },
      });
      rights.push(removed);
      const granted = yield* record({
        actor,
        role,
        scope,
        subject: { verb: "access.member.granted", personId },
      });
      rights.push(granted);
    } else if (role !== held.role_id) {
      const updated = yield* record({
        actor,
        role,
        scope,
        subject: { verb: "access.member.updated", personId, previousRoleId: held.role_id },
      });
      rights.push(updated);
    }
    return { result: yield* fetchOne(membership), events: rights };
  });

  const update: Shape["update"] = (principal, membership, change) =>
    authorizer.run(
      principal,
      "member.update",
      {
        resource: membership,
        ...(change.scope === undefined ? {} : { scope: change.scope }),
        ...(change.role === undefined ? {} : { role: change.role }),
      },
      (proof) => move(proof),
    );

  const remove: Shape["remove"] = (principal, membership) =>
    authorizer.run(
      principal,
      "member.remove",
      { resource: membership },
      Effect.fn("Memberships.remove")(function* (proof) {
        const sql = yield* WriteSql;
        const { resource } = proof.targets;
        const removed = yield* NodeAdmins.kept(
          sql`
            DELETE FROM membership WHERE id = ${resource}
            RETURNING id, person_id, scope, role_id
          `.pipe(Rows.oneOr(RemovedMembershipRow, () => NotFound.make({ resource }))),
        );
        const rights = yield* notifyRights([removed.scope], removed.person_id, resource);
        const filed = yield* record({
          actor: PrincipalLoader.actorKey(proof.actor),
          role: removed.role_id,
          scope: removed.scope,
          subject: { verb: "access.member.removed", personId: removed.person_id },
        });
        return { result: undefined, events: [...rights, filed] };
      }),
    );

  const invites: Shape["invites"] = (principal, home) =>
    authorizer.read(
      principal,
      Effect.fn("Memberships.invites")(function* (viewer) {
        const sql = yield* ReadSql;
        yield* viewer.require("invite.list", Roles.targetOf(home));
        const now = yield* Clock.currentTimeMillis;
        const rows = yield* sql`
          SELECT ${sql.literal(INVITE_COLUMNS)} FROM invite
          WHERE ${heldIn(sql, home)} ORDER BY created_at DESC, id DESC
        `.pipe(Rows.all(InviteRow));
        return Arr.map(rows, (row) => inviteOf(row, now));
      }),
    );

  const createInvite: Shape["createInvite"] = (principal, input) => {
    const additional = input.additionalScopes ?? [];
    return authorizer.run(
      principal,
      "invite.create",
      { scope: input.scope, role: input.role },
      Effect.fn("Memberships.createInvite")(function* (proof) {
        const sql = yield* WriteSql;
        const { role, scope } = proof.targets;
        const places = yield* PrincipalLoader.resolvePlaces([scope, ...additional]);
        const place = places.get(scope);
        if (place === undefined) {
          return yield* NotFound.make({ resource: scope });
        }
        const org = orgOf(place);
        const elsewhere = Arr.findFirst(additional, (other) => orgOf(places.get(other)) !== org);
        if (Option.isSome(elsewhere)) {
          return yield* NotFound.make({ resource: elsewhere.value });
        }
        const additionalJson = yield* Effect.orDie(encodeScopes(additional));
        const id = yield* Ids.make("inv");
        const now = yield* Clock.currentTimeMillis;
        const minted = yield* credentials.mint("invite", id);
        const row = yield* sql`
          INSERT INTO invite
            (id, organisation_id, role_id, scope, additional_scopes_json, code_hash,
              created_by_person_id, created_at, expires_at)
          VALUES (${id}, ${org}, ${role}, ${scope}, ${additionalJson}, ${minted.hash},
            ${proof.actor.personId}, ${now}, ${now + INVITE_TTL_MS})
          RETURNING ${sql.literal(INVITE_COLUMNS)}
        `.pipe(Rows.one(InviteRow));
        const created: Access.InviteCreated = {
          invite: inviteOf(row, now),
          code: Redacted.value(minted.secret),
        };
        const filed = yield* record({
          actor: PrincipalLoader.actorKey(proof.actor),
          role,
          scope,
          additional,
          subject: { verb: "access.invite.created", inviteId: id },
        });
        return { result: created, events: [filed] };
      }),
      {
        additionalChecks: Arr.map(additional, (scope) => ({
          action: "invite.create" as const,
          targets: { scope, role: input.role },
        })),
      },
    );
  };

  const previewInvite: Shape["previewInvite"] = Effect.fn("Memberships.previewInvite")(
    function* (code) {
      const now = yield* Clock.currentTimeMillis;
      const found = yield* readDb.read(preview(Credentials.idOf(code), now));
      if (
        found === undefined ||
        !(yield* credentials.matches("invite", code, found.row.code_hash))
      ) {
        return yield* InviteInvalid.make({});
      }
      const { additionalScopeNames, row, scopeName } = found;
      return {
        organisationName: row.organisation_name,
        roleName: row.role_name,
        scope: row.scope,
        scopeName,
        ...additionalOf(row.additional_scopes_json),
        ...(additionalScopeNames.length === 0 ? {} : { additionalScopeNames }),
        expiresAt: DateTime.makeUnsafe(row.expires_at),
      };
    },
  );

  const verifyInvite = Effect.fn("Memberships.verifyInvite")(function* (
    invite: Ids.InviteId,
    code: Redacted.Redacted<string>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const row = yield* offer(invite, now);
    if (row === undefined || !(yield* credentials.matches("invite", code, row.code_hash))) {
      return yield* InviteInvalid.make({});
    }
    const scopes = [row.scope, ...row.additional_scopes_json];
    const places = yield* PrincipalLoader.resolvePlaces(scopes);
    // Recheck the inviter's current standing and ceiling so demotion or role edits cannot escalate.
    const inviter = yield* PrincipalLoader.loadPerson(row.created_by_person_id);
    if (inviter === undefined) {
      return yield* InviteInvalid.make({});
    }
    const permissions = PrincipalLoader.permissionsOf(row);
    const grantable = Arr.every(scopes, (scope) => {
      const place = places.get(scope);
      return (
        place !== undefined &&
        orgOf(place) === row.organisation_id &&
        PermissionRules.canGrantRoleOnScope(inviter, permissions, place)
      );
    });
    if (!grantable) {
      return yield* InviteInvalid.make({});
    }
    return { role: row.role_id, scope: row.scope, additional: row.additional_scopes_json };
  });

  const spend = Effect.fn("Memberships.spend")(function* (
    invite: Ids.InviteId,
    offered: {
      readonly role: Ids.RoleId;
      readonly scope: Access.Scope;
      readonly additional: ReadonlyArray<Access.Scope>;
    },
    person: Ids.PersonId,
  ) {
    const sql = yield* WriteSql;
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
      UPDATE invite SET used_at = ${now}, used_by_person_id = ${person}
      WHERE id = ${invite} AND used_at IS NULL
    `;
    // The role an invite brings replaces the one already held there, the last node admin's too.
    const { additional, role, scope } = offered;
    const id = yield* NodeAdmins.kept(put({ person, role, scope, now }));
    const rights = yield* notifyRights([scope], person, id);
    const others = yield* Effect.forEach(
      additional,
      (other) =>
        Effect.flatMap(put({ person, role, scope: other, now }), (held) =>
          notifyRights([other], person, held),
        ),
      { concurrency: 1 },
    );
    const filed = yield* record({
      actor: `person:${person}`,
      role,
      scope,
      additional,
      subject: { verb: "access.invite.accepted", inviteId: invite },
    });
    return {
      result: yield* fetchOne(id),
      events: [...rights, ...Arr.flatten(others), filed],
    };
  });

  const acceptInvite: Shape["acceptInvite"] = Effect.fn("Memberships.acceptInvite")(
    function* (code, account) {
      const invite = Credentials.idOf(code);
      if (!isInviteId(invite)) {
        return yield* InviteInvalid.make({});
      }
      if (account.kind === "existing") {
        return yield* authorizer.run(
          account.principal,
          "invite.accept",
          { resource: invite },
          (proof) =>
            Effect.flatMap(verifyInvite(proof.targets.resource, code), (offered) =>
              spend(proof.targets.resource, offered, proof.actor.personId),
            ),
        );
      }
      // Reject invalid invite codes before running Argon2id or probing username availability.
      yield* readDb.read(verifyInvite(invite, code));
      const passwordHash = yield* credentials.hashPassword(account.password);
      const person = yield* Ids.make("per");
      return yield* authorizer.runSystem(
        "invite",
        "invite.accept",
        { resource: invite },
        Effect.fn("Memberships.join")(function* (proof) {
          const offered = yield* verifyInvite(proof.targets.resource, code);
          const now = yield* Clock.currentTimeMillis;
          yield* Users.insert({
            id: person,
            username: account.username,
            passwordHash,
            now,
          });
          return yield* spend(proof.targets.resource, offered, person);
        }),
      );
    },
  );

  const withdrawInvite: Shape["withdrawInvite"] = (principal, invite) =>
    authorizer.run(
      principal,
      "invite.withdraw",
      { resource: invite },
      Effect.fn("Memberships.withdrawInvite")(function* (proof) {
        const sql = yield* WriteSql;
        const now = yield* Clock.currentTimeMillis;
        const row = yield* sql`
          UPDATE invite SET withdrawn_at = ${now}
          WHERE id = ${proof.targets.resource} AND used_at IS NULL AND withdrawn_at IS NULL
          RETURNING ${sql.literal(INVITE_COLUMNS)}
        `.pipe(Rows.oneOr(InviteRow, () => NotFound.make({ resource: invite })));
        const filed = yield* record({
          actor: PrincipalLoader.actorKey(proof.actor),
          role: row.role_id,
          scope: row.scope,
          additional: row.additional_scopes_json,
          subject: { verb: "access.invite.withdrawn", inviteId: invite },
        });
        return { result: undefined, events: [filed] };
      }),
    );

  const removeInvite: Shape["removeInvite"] = (principal, home, invite) =>
    authorizer.run(
      principal,
      "invite.remove",
      Roles.targetOf(home),
      Effect.fn("Memberships.removeInvite")(function* (proof) {
        const sql = yield* WriteSql;
        const now = yield* Clock.currentTimeMillis;
        const removed = yield* sql`
          DELETE FROM invite
          WHERE id = ${invite} AND ${heldIn(sql, home)} AND ${finished(sql, now)}
          RETURNING ${sql.literal(INVITE_COLUMNS)}
        `.pipe(Rows.oneOption(InviteRow));
        if (Option.isNone(removed)) {
          const pending = yield* sql`
            SELECT ${sql.literal(INVITE_COLUMNS)} FROM invite
            WHERE id = ${invite} AND ${heldIn(sql, home)}
          `.pipe(Rows.oneOption(InviteRow));
          return yield* Option.isSome(pending)
            ? Conflict.make({
                code: "invite_pending",
                detail: "This invite is still pending. Withdraw it before removing it.",
              })
            : NotFound.make({ resource: invite });
        }
        const row = removed.value;
        const filed = yield* record({
          actor: PrincipalLoader.actorKey(proof.actor),
          home,
          role: row.role_id,
          scope: row.scope,
          additional: row.additional_scopes_json,
          subject: { verb: "access.invite.removed", inviteId: invite },
        });
        const gone = resourceDeleted({ scope: homeScopeOf(home), resourceId: invite, now });
        return { result: undefined, events: [gone, filed] };
      }),
    );

  const clearInvites: Shape["clearInvites"] = (principal, home) =>
    authorizer.run(
      principal,
      "invite.remove",
      Roles.targetOf(home),
      Effect.fn("Memberships.clearInvites")(function* (proof) {
        const sql = yield* WriteSql;
        const now = yield* Clock.currentTimeMillis;
        const removed = yield* sql`
          DELETE FROM invite WHERE ${heldIn(sql, home)} AND ${finished(sql, now)} RETURNING id
        `.pipe(Rows.all(Schema.Struct({ id: Ids.InviteId })));
        if (removed.length === 0) return { result: { removed: 0 }, events: [] };
        const filed = yield* append({
          home,
          at: now,
          actor: PrincipalLoader.actorKey(proof.actor),
          verb: "access.invites.cleared",
          detail: { count: `${removed.length}` },
        });
        const gone = Arr.map(removed, ({ id }) =>
          resourceDeleted({ scope: homeScopeOf(home), resourceId: id, now }),
        );
        return { result: { removed: removed.length }, events: [...gone, filed] };
      }),
    );

  return Memberships.of({
    list,
    get,
    grant,
    update,
    remove,
    invites,
    createInvite,
    previewInvite,
    acceptInvite,
    withdrawInvite,
    removeInvite,
    clearInvites,
  });
});

export const layer = Layer.effect(Memberships, make);
