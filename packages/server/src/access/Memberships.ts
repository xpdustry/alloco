import { Access, Ids, Permissions } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { Statement } from "effect/sql";

import { ReadDb } from "#store/ReadDb.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { InviteInvalid } from "./AccessErrors.ts";
import { Authorizer, rightsChanged, type Viewer } from "./Authorizer.ts";
import * as Credentials from "./Credentials.ts";
import * as People from "./People.ts";
import * as PermissionRules from "./PermissionRules.ts";
import type { Place } from "./PermissionRules.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";
import { actorKey, type Principal } from "./PrincipalLoader.ts";
import * as Writes from "./Writes.ts";
import { type Home, homeColumn } from "./Writes.ts";

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const MembershipRow = Schema.Struct({
  ...Access.Membership.fields,
  person: Schema.fromJsonString(
    Schema.Struct({ ...Access.PersonSummary.fields, disabled: Schema.BooleanFromBit }),
  ),
  createdAt: Schema.DateTimeUtcFromMillis,
});

const fetch = (where: (sql: Query) => Statement.Fragment) =>
  ReadSql.use(
    (sql) => sql`
      SELECT m.id, m.role_id AS roleId, m.scope, m.created_at AS createdAt,
        json_object('id', p.id, 'username', p.username, 'disabled', p.disabled_at IS NOT NULL)
          AS person
      FROM membership m JOIN person p ON p.id = m.person_id
      WHERE ${where(sql)} ORDER BY p.username, m.scope
    `,
  ).pipe(Rows.all(MembershipRow));

const fetchOne = (id: Ids.MembershipId) =>
  Effect.flatMap(
    fetch((sql) => sql`m.id = ${id}`),
    Rows.firstOr(() => NotFound.make({ resource: id })),
  );

const RoleRow = Schema.Struct({
  id: Ids.RoleId,
  name: Schema.String,
  permissions: PrincipalLoader.StoredPermissions,
});

const rolesOf = Effect.fn("Memberships.rolesOf")(function* (ids: ReadonlyArray<Ids.RoleId>) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT id, name, permissions_json AS permissions FROM role
    WHERE ${sql.in("id", ids)} AND deleted_at IS NULL ORDER BY created_at, id
  `.pipe(Rows.all(RoleRow));
  return rows.map((row): Access.MembershipRole => ({
    ...row,
    permissions: Permissions.sorted(Permissions.closed(row.permissions)),
    builtIn: PrincipalLoader.isBuiltIn(row.id),
  }));
});

type Located = Effect.Success<ReturnType<typeof PrincipalLoader.locate>>;

const placeOf = (scope: Access.Scope, located: Located): Access.MembershipPlace => {
  const { path = null, place } = located.get(scope) ?? {};
  return {
    scope,
    kind: Access.parseScope(scope).kind,
    orgId: place === undefined || place.kind === "node" ? null : place.org,
    projectId: place?.kind === "project" || place?.kind === "unit" ? place.project : null,
    path,
  };
};

const nameOf = (scope: Access.Scope, located: Located) =>
  located.get(scope)?.path.join(" / ") || null;

const homeOf = (place: Place): Home => (place.kind === "node" ? Access.NODE_SCOPE : place.org);

const MembershipIdRow = Schema.Struct({ id: Ids.MembershipId });

/** Gives `person` a role on `scope`, in place of the one they hold there. */
export const put = Effect.fn("Memberships.put")(function* (held: {
  readonly person: Ids.PersonId;
  readonly role: Ids.RoleId;
  readonly scope: Access.Scope;
}) {
  const sql = yield* WriteSql;
  const now = yield* Clock.currentTimeMillis;
  const { id } = yield* sql`
    INSERT INTO membership (id, person_id, role_id, scope, created_at)
    VALUES (${yield* Ids.make("mem")}, ${held.person}, ${held.role}, ${held.scope}, ${now})
    ON CONFLICT (person_id, scope) DO UPDATE SET role_id = excluded.role_id
    RETURNING id
  `.pipe(Rows.one(MembershipIdRow));
  return id;
});

/** Tells of new rights on `scope`; the person too when it is the node, for what they see of it. */
const notifyRights = (
  scope: Access.Scope,
  { id, person }: { readonly id: Ids.MembershipId; readonly person: Ids.PersonId },
) =>
  Effect.forEach(
    scope === Access.NODE_SCOPE ? [scope, `person:${person}` as const] : [scope],
    (on) => rightsChanged({ scope: on, resourceId: id }),
    { concurrency: 1 },
  );

const NameRow = Schema.Struct({ name: Schema.String });

/** Files a change of who holds `role` on `scopes`, by the names they have now. */
const file = Effect.fn("Memberships.file")(function* (
  entry: Pick<Parameters<typeof Writes.file>[0], "actor" | "verb" | "detail"> & {
    readonly home?: Home;
    readonly role: Ids.RoleId;
    readonly scopes: Arr.NonEmptyReadonlyArray<Access.Scope>;
  },
) {
  const { actor, detail, role, scopes, verb } = entry;
  const sql = yield* ReadSql;
  const located = yield* PrincipalLoader.locate(scopes);
  const place = located.get(scopes[0])?.place;
  const home = entry.home ?? (place === undefined ? undefined : homeOf(place));
  if (home === undefined) return yield* Effect.die("a membership changed on a missing place");
  const { name } = yield* sql`SELECT name FROM role WHERE id = ${role}`.pipe(Rows.one(NameRow));
  return yield* Writes.file({
    home,
    actor,
    verb,
    detail: {
      ...detail,
      roleId: role,
      role: name,
      scopes: scopes.join(", "),
      places: scopes.map((scope) => nameOf(scope, located) ?? scope).join(", "),
    },
  });
});

/**
 * Whether `viewer` could already find `person`: in the people list, or the member list of a place
 * that shows one of their memberships. Lists show what is held at, above and inside their place.
 */
const findable = Effect.fn("Memberships.findable")(function* (
  { allows, subject }: Viewer,
  person: Ids.PersonId,
) {
  if (yield* allows("person.list", {})) return true;
  const { own, owner } = subject;
  const held = yield* fetch((sql) => sql`p.id = ${person} AND m.scope <> 'node'`);
  const places = yield* PrincipalLoader.resolvePlaces(held.map(({ scope }) => scope));
  const lists = [
    ...places.values(),
    ...own.map((g) => g.place),
    ...owner.map((g) => g.place),
  ].filter(
    (place) =>
      PermissionRules.holds(own, "members.read", place) &&
      PermissionRules.holds(owner, "members.read", place),
  );
  return [...places.values()].some((place) =>
    lists.some((list) => PermissionRules.touches(list, place)),
  );
});

const Scopes = Schema.fromJsonString(Schema.Array(Access.Scope));
const encodeScopes = Schema.encodeEffect(Scopes);

const InviteRow = Schema.Struct({
  ...Access.Invite.fields,
  additionalScopes: Scopes,
  createdAt: Schema.DateTimeUtcFromMillis,
  expiresAt: Schema.DateTimeUtcFromMillis,
});

const inviteColumns = (sql: Query, now: number) => sql`
  id, organisation_id AS organisationId, role_id AS roleId, scope,
  additional_scopes_json AS additionalScopes, created_by_person_id AS createdBy,
  created_at AS createdAt, expires_at AS expiresAt, used_by_person_id AS usedBy,
  CASE WHEN used_at IS NOT NULL THEN 'used' WHEN withdrawn_at IS NOT NULL THEN 'withdrawn'
    WHEN expires_at <= ${now} THEN 'expired' ELSE 'pending' END AS state`;

/** Leaves out the further places of an invite to one. */
const inviteOf = ({ additionalScopes, ...invite }: typeof InviteRow.Type): Access.Invite =>
  additionalScopes.length === 0 ? invite : { ...invite, additionalScopes };

const inHome = (sql: Query, home: Home) => sql`organisation_id IS ${homeColumn(home)}`;

const isFinished = (sql: Query, now: number) =>
  sql`(used_at IS NOT NULL OR withdrawn_at IS NOT NULL OR expires_at <= ${now})`;

const fileInvite = (
  invite: typeof InviteRow.Type,
  actor: PrincipalLoader.Actor,
  verb: "access.invite.created" | "access.invite.withdrawn" | "access.invite.removed",
) =>
  file({
    actor: actorKey(actor),
    verb,
    home: invite.organisationId ?? Access.NODE_SCOPE,
    role: invite.roleId,
    scopes: [invite.scope, ...invite.additionalScopes],
    detail: { inviteId: invite.id },
  });

const invitesChanged = (home: Home) => Writes.changed("invites", Writes.homeScope(home), null);

const OfferRow = Schema.Struct({
  codeHash: Schema.String,
  organisationId: Schema.NullOr(Ids.OrgId),
  organisationName: Schema.NullOr(Schema.String),
  roleId: Ids.RoleId,
  roleName: Schema.String,
  permissions: PrincipalLoader.StoredPermissions,
  scope: Access.Scope,
  additionalScopes: Scopes,
  createdBy: Ids.PersonId,
  expiresAt: Schema.DateTimeUtcFromMillis,
});

const isInviteId = Schema.is(Ids.InviteId);

type Account =
  | { readonly kind: "existing"; readonly principal: Principal }
  | {
      readonly kind: "new";
      readonly username: string;
      readonly password: Redacted.Redacted<string>;
    };

export const Memberships = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const credentials = yield* Credentials.Credentials;

  /**
   * Memberships at, above or inside `scope`, with their roles and places. Those on the node are
   * the node's to list.
   */
  const list = (principal: Principal, scope: Access.Scope) =>
    authorizer.read(
      principal,
      Effect.fn("Memberships.list")(function* (viewer) {
        yield* viewer.require("member.list", { scope });
        const all = yield* fetch((sql) => sql`1 = 1`);
        const located = yield* PrincipalLoader.locate([scope, ...all.map((each) => each.scope)]);
        const target = located.get(scope)?.place;
        const memberships = all.filter((membership) => {
          const held = located.get(membership.scope)?.place;
          if (target === undefined || held === undefined) return false;
          if (held.kind === "node") return target.kind === "node";
          return PermissionRules.touches(held, target);
        });
        return {
          memberships,
          roles: yield* rolesOf(Arr.dedupe(memberships.map((each) => each.roleId))),
          places: Arr.dedupe(memberships.map((each) => each.scope)).map((each) =>
            placeOf(each, located),
          ),
        };
      }),
    );

  const grant = (
    principal: Principal,
    input: {
      readonly person: Ids.PersonId;
      readonly scope: Access.Scope;
      readonly role: Ids.RoleId;
    },
  ) => {
    const { person, role, scope } = input;
    return authorizer.run(
      principal,
      "member.grant",
      { scope, role, resource: person },
      Effect.fn("Memberships.grant")(function* ({ actor }, viewer) {
        const sql = yield* ReadSql;
        yield* sql`SELECT id FROM person WHERE id = ${person} AND deactivated_at IS NULL`.pipe(
          Rows.orNotFound(person),
        );
        // A role given shows who holds it, so an account the caller could not find never was.
        if (!(yield* findable(viewer, person))) return yield* NotFound.make({ resource: person });
        const held = yield* fetch((sql) => sql`p.id = ${person} AND m.scope = ${scope}`);
        if (held.length > 0) {
          return yield* Conflict.make({
            code: "already_exists",
            detail: `${person} already holds a role on ${scope}.`,
          });
        }
        const id = yield* put(input);
        const filed = yield* file({
          actor: actorKey(actor),
          verb: "access.member.granted",
          role,
          scopes: [scope],
          detail: { personId: person },
        });
        return {
          result: yield* fetchOne(id),
          events: [...(yield* notifyRights(scope, { id, person })), filed],
        };
      }),
    );
  };

  /** Moves a membership, changes its role, or both. */
  const update = (
    principal: Principal,
    id: Ids.MembershipId,
    change: { readonly scope?: Access.Scope | undefined; readonly role?: Ids.RoleId | undefined },
  ) =>
    authorizer.run(
      principal,
      "member.update",
      {
        resource: id,
        ...(change.scope === undefined ? {} : { scope: change.scope }),
        ...(change.role === undefined ? {} : { role: change.role }),
      },
      Effect.fn("Memberships.update")(function* (proof) {
        const sql = yield* WriteSql;
        const held = yield* fetchOne(id);
        const { scope = held.scope, role = held.roleId } = change;
        yield* sql`UPDATE membership SET scope = ${scope}, role_id = ${role} WHERE id = ${id}`.pipe(
          Writes.orTaken(`${held.person.id} already holds a role on ${scope}.`),
          Writes.keepingAdmin,
        );
        const actor = actorKey(proof.actor);
        const person = held.person.id;
        const rights = yield* notifyRights(scope, { id, person });
        const detail = { personId: person };
        if (held.scope !== scope) {
          // Two entries: the old place's organisation never reads of the new one's.
          const left = yield* notifyRights(held.scope, { id, person });
          const from = { actor, role: held.roleId, detail };
          const removed = yield* file({
            ...from,
            verb: "access.member.removed",
            scopes: [held.scope],
          });
          const granted = yield* file({
            ...from,
            verb: "access.member.granted",
            role,
            scopes: [scope],
          });
          const events = [...left, ...rights, removed, granted];
          return { result: yield* fetchOne(id), events };
        }
        if (role === held.roleId) return { result: held, events: rights };
        const updated = yield* file({
          actor,
          verb: "access.member.updated",
          role,
          scopes: [scope],
          detail: { ...detail, previousRoleId: held.roleId },
        });
        return { result: yield* fetchOne(id), events: [...rights, updated] };
      }),
    );

  const remove = (principal: Principal, id: Ids.MembershipId) =>
    authorizer.run(
      principal,
      "member.remove",
      { resource: id },
      Effect.fn("Memberships.remove")(function* ({ actor }) {
        const sql = yield* WriteSql;
        const { person, roleId, scope } = yield* fetchOne(id);
        yield* Writes.keepingAdmin(sql`DELETE FROM membership WHERE id = ${id}`);
        const filed = yield* file({
          actor: actorKey(actor),
          verb: "access.member.removed",
          role: roleId,
          scopes: [scope],
          detail: { personId: person.id },
        });
        const rights = yield* notifyRights(scope, { id, person: person.id });
        return { result: undefined, events: [...rights, filed] };
      }),
    );

  const invites = (principal: Principal, home: Home) =>
    authorizer.read(
      principal,
      Effect.fn("Memberships.invites")(function* (viewer) {
        const sql = yield* ReadSql;
        yield* viewer.require("invite.list", Writes.targetOf(home));
        const now = yield* Clock.currentTimeMillis;
        const rows = yield* sql`
          SELECT ${inviteColumns(sql, now)} FROM invite
          WHERE ${inHome(sql, home)} ORDER BY created_at DESC, id DESC
        `.pipe(Rows.all(InviteRow));
        return rows.map(inviteOf);
      }),
    );

  /** Makes a code good once, for seven days, to one or more places of one organisation. */
  const createInvite = (
    principal: Principal,
    input: {
      readonly scope: Access.Scope;
      readonly additionalScopes?: ReadonlyArray<Access.Scope> | undefined;
      readonly role: Ids.RoleId;
    },
  ) => {
    const { additionalScopes = [], role, scope } = input;
    return authorizer.run(
      principal,
      "invite.create",
      { scope, role },
      Effect.fn("Memberships.createInvite")(function* ({ actor }) {
        const sql = yield* WriteSql;
        const places = yield* PrincipalLoader.resolvePlaces([scope, ...additionalScopes]);
        const homeAt = (on: Access.Scope) => {
          const place = places.get(on);
          return place === undefined ? undefined : homeOf(place);
        };
        const home = homeAt(scope);
        const elsewhere = [scope, ...additionalScopes].find((on) => homeAt(on) !== home);
        if (home === undefined || elsewhere !== undefined) {
          return yield* NotFound.make({ resource: elsewhere ?? scope });
        }
        const id = yield* Ids.make("inv");
        const now = yield* Clock.currentTimeMillis;
        const minted = yield* credentials.mint("invite", id);
        const row = yield* sql`
          INSERT INTO invite
            (id, organisation_id, role_id, scope, additional_scopes_json, code_hash,
              created_by_person_id, created_at, expires_at)
          VALUES (${id}, ${homeColumn(home)}, ${role}, ${scope},
            ${yield* Effect.orDie(encodeScopes(additionalScopes))}, ${minted.hash},
            ${actor.personId}, ${now}, ${now + INVITE_TTL_MS})
          RETURNING ${inviteColumns(sql, now)}
        `.pipe(Rows.one(InviteRow));
        return {
          result: { invite: inviteOf(row), code: Redacted.value(minted.secret) },
          events: [yield* fileInvite(row, actor, "access.invite.created")],
        };
      }),
      {
        additionalChecks: additionalScopes.map((on) => ({
          action: "invite.create",
          targets: { scope: on, role },
        })),
      },
    );
  };

  /** The pending invite `code` opens. */
  const offered = Effect.fn("Memberships.offered")(function* (code: Redacted.Redacted<string>) {
    const sql = yield* ReadSql;
    const now = yield* Clock.currentTimeMillis;
    const [offer] = yield* sql`
      SELECT i.code_hash AS codeHash, i.organisation_id AS organisationId,
        o.name AS organisationName, i.role_id AS roleId, r.name AS roleName,
        r.permissions_json AS permissions, i.scope,
        i.additional_scopes_json AS additionalScopes, i.created_by_person_id AS createdBy,
        i.expires_at AS expiresAt
      FROM invite i
      LEFT JOIN organisation o ON o.id = i.organisation_id AND o.deleted_at IS NULL
      JOIN role r ON r.id = i.role_id AND r.deleted_at IS NULL
      WHERE i.id = ${Credentials.idOf(code)} AND i.used_at IS NULL AND i.withdrawn_at IS NULL
        AND i.expires_at > ${now} AND (i.scope = 'node' OR o.id IS NOT NULL)
    `.pipe(Rows.all(OfferRow));
    if (offer === undefined || !(yield* credentials.matches("invite", code, offer.codeHash))) {
      return yield* InviteInvalid.make({});
    }
    return offer;
  });

  const previewInvite = (code: Redacted.Redacted<string>) =>
    readDb.read(
      Effect.gen(function* () {
        const offer = yield* offered(code);
        const { additionalScopes, expiresAt, organisationName, roleName, scope } = offer;
        const located = yield* PrincipalLoader.locate([scope, ...additionalScopes]);
        const preview: Access.InvitePreview = {
          organisationName,
          roleName,
          scope,
          scopeName: nameOf(scope, located),
          ...(additionalScopes.length === 0
            ? {}
            : {
                additionalScopes,
                additionalScopeNames: additionalScopes.map((on) => nameOf(on, located)),
              }),
          expiresAt,
        };
        return preview;
      }),
    );

  /** The offer of `code`, while whoever made it may still give its role on each of its places. */
  const verified = Effect.fn("Memberships.verified")(function* (code: Redacted.Redacted<string>) {
    const offer = yield* offered(code);
    const inviter = yield* PrincipalLoader.loadPerson(offer.createdBy);
    const places = yield* PrincipalLoader.resolvePlaces([offer.scope, ...offer.additionalScopes]);
    const permissions = Permissions.closed(offer.permissions);
    const isGood =
      inviter !== undefined &&
      [offer.scope, ...offer.additionalScopes].every((scope) => {
        const place = places.get(scope);
        return (
          place !== undefined &&
          homeColumn(homeOf(place)) === offer.organisationId &&
          PermissionRules.canGrantRole(inviter, permissions, place)
        );
      });
    return isGood ? offer : yield* InviteInvalid.make({});
  });

  const spend = Effect.fn("Memberships.spend")(function* (
    invite: Ids.InviteId,
    { additionalScopes, roleId: role, scope }: typeof OfferRow.Type,
    person: Ids.PersonId,
  ) {
    const sql = yield* WriteSql;
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
      UPDATE invite SET used_at = ${now}, used_by_person_id = ${person} WHERE id = ${invite}
    `;
    const join = Effect.fnUntraced(function* (on: Access.Scope) {
      // The role an invite brings replaces the one held there, the last node admin's too.
      const id = yield* Writes.keepingAdmin(put({ person, role, scope: on }));
      return { id, rights: yield* notifyRights(on, { id, person }) };
    });
    const first = yield* join(scope);
    const others = yield* Effect.forEach(additionalScopes, join, { concurrency: 1 });
    const filed = yield* file({
      actor: `person:${person}`,
      verb: "access.invite.accepted",
      role,
      scopes: [scope, ...additionalScopes],
      detail: { inviteId: invite },
    });
    return {
      result: yield* fetchOne(first.id),
      events: [...first.rights, ...others.flatMap(({ rights }) => rights), filed],
    };
  });

  /** Joins every place an invite names or none, and answers the membership on its first. */
  const acceptInvite = Effect.fn("Memberships.acceptInvite")(function* (
    code: Redacted.Redacted<string>,
    account: Account,
  ) {
    const invite = Credentials.idOf(code);
    if (!isInviteId(invite)) return yield* InviteInvalid.make({});
    const targets = { resource: invite };
    if (account.kind === "existing") {
      return yield* authorizer.run(account.principal, "invite.accept", targets, ({ actor }) =>
        Effect.flatMap(verified(code), (offer) => spend(invite, offer, actor.personId)),
      );
    }
    // Refuse a bad code before hashing a password or telling whether a username is free.
    yield* readDb.read(verified(code));
    const passwordHash = yield* credentials.hashPassword(account.password);
    const person = yield* Ids.make("per");
    return yield* authorizer.runSystem(
      "invite",
      "invite.accept",
      targets,
      Effect.fn("Memberships.join")(function* () {
        const offer = yield* verified(code);
        yield* People.insert({ id: person, username: account.username, passwordHash });
        return yield* spend(invite, offer, person);
      }),
    );
  });

  const withdrawInvite = (principal: Principal, id: Ids.InviteId) =>
    authorizer.run(
      principal,
      "invite.withdraw",
      { resource: id },
      Effect.fn("Memberships.withdrawInvite")(function* ({ actor }) {
        const sql = yield* WriteSql;
        const now = yield* Clock.currentTimeMillis;
        const row = yield* sql`
          UPDATE invite SET withdrawn_at = ${now}
          WHERE id = ${id} AND used_at IS NULL AND withdrawn_at IS NULL
          RETURNING ${inviteColumns(sql, now)}
        `.pipe(Rows.oneOr(InviteRow, () => NotFound.make({ resource: id })));
        const filed = yield* fileInvite(row, actor, "access.invite.withdrawn");
        return { result: undefined, events: [filed] };
      }),
    );

  /** Removes a finished invite. */
  const removeInvite = (principal: Principal, home: Home, id: Ids.InviteId) =>
    authorizer.run(
      principal,
      "invite.remove",
      Writes.targetOf(home),
      Effect.fn("Memberships.removeInvite")(function* ({ actor }) {
        const sql = yield* WriteSql;
        const now = yield* Clock.currentTimeMillis;
        const row = yield* sql`
          SELECT ${inviteColumns(sql, now)} FROM invite WHERE id = ${id} AND ${inHome(sql, home)}
        `.pipe(Rows.oneOr(InviteRow, () => NotFound.make({ resource: id })));
        if (row.state === "pending") {
          return yield* Conflict.make({
            code: "invite_pending",
            detail: "This invite is still pending. Revoke it before removing it.",
          });
        }
        yield* sql`DELETE FROM invite WHERE id = ${id}`;
        const filed = yield* fileInvite(row, actor, "access.invite.removed");
        return { result: undefined, events: [yield* invitesChanged(home), filed] };
      }),
    );

  /** Removes every finished invite. */
  const clearInvites = (principal: Principal, home: Home) =>
    authorizer.run(
      principal,
      "invite.remove",
      Writes.targetOf(home),
      Effect.fn("Memberships.clearInvites")(function* ({ actor }) {
        const sql = yield* WriteSql;
        const now = yield* Clock.currentTimeMillis;
        const { length: removed } = yield* sql`
          DELETE FROM invite WHERE ${inHome(sql, home)} AND ${isFinished(sql, now)} RETURNING id
        `;
        if (removed === 0) return { result: { removed } };
        const filed = yield* Writes.file({
          home,
          actor: actorKey(actor),
          verb: "access.invites.cleared",
          detail: { count: `${removed}` },
        });
        return { result: { removed }, events: [yield* invitesChanged(home), filed] };
      }),
    );

  return {
    list,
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
  };
});
