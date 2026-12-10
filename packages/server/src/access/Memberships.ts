import { Access, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { SqlClient, type Statement } from "effect/sql";

import type { CommitFailure } from "#store/Commit.ts";
import { type StoreFailure, NotFound, Conflict } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";

import {
  type Authorized,
  Authorizer,
  type ReadFailure,
  rightsChanged,
  type RunFailure,
  type Seen,
} from "./Authorizer.ts";
import * as Credentials from "./Credentials.ts";
import { type Forbidden, InviteInvalid } from "./Errors.ts";
import * as NodeAdmins from "./NodeAdmins.ts";
import * as PermissionMatrix from "./PermissionMatrix.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";
import * as Roles from "./Roles.ts";
import type { ActionTargets } from "./Targets.ts";
import * as Users from "./Users.ts";

type Account =
  | { readonly kind: "existing"; readonly principal: PrincipalLoader.Principal }
  | {
      readonly kind: "new";
      readonly username: string;
      readonly password: Redacted.Redacted<string>;
    };

interface Shape {
  /**
   * Lists memberships whose scope covers, matches, or lies inside `scope`. Those held on the node
   * are the node's to list: an organisation's list names none of them.
   */
  readonly list: (
    principal: PrincipalLoader.Principal,
    scope: Access.Scope,
  ) => Effect.Effect<Seen<ReadonlyArray<Access.Membership>>, ReadFailure<Forbidden | NotFound>>;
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
   * Creates a single-use invite link valid for seven days, to a place inside an organisation or
   * to the node itself; enforces the grant ceiling as `grant` does.
   */
  readonly createInvite: (
    principal: PrincipalLoader.Principal,
    input: { readonly scope: Access.Scope; readonly role: Ids.RoleId },
  ) => Effect.Effect<Access.InviteCreated, RunFailure<NotFound>>;
  readonly previewInvite: (
    code: Redacted.Redacted<string>,
  ) => Effect.Effect<Access.InvitePreview, InviteInvalid | StoreFailure>;
  /**
   * Accepts an invite for an existing session or creates a new account. Refused as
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
  ...Users.PersonRow.fields,
});
const HeldRow = Schema.Struct({ scope: Access.Scope, role_id: Ids.RoleId });
const InviteRow = Schema.Struct({
  id: Ids.InviteId,
  organisation_id: Schema.NullOr(Ids.OrgId),
  role_id: Ids.RoleId,
  scope: Access.Scope,
  created_by_person_id: Ids.PersonId,
  created_at: Schema.Int,
  expires_at: Schema.Int,
  used_at: Schema.NullOr(Schema.Int),
  withdrawn_at: Schema.NullOr(Schema.Int),
});
const OfferRow = Schema.Struct({
  code_hash: Schema.String,
  role_id: Ids.RoleId,
  scope: Access.Scope,
  created_by_person_id: Ids.PersonId,
  expires_at: Schema.Int,
  organisation_name: Schema.NullOr(Schema.String),
  role_name: Schema.String,
  scope_name: Schema.NullOr(Schema.String),
  ...PrincipalLoader.LEVEL_COLUMNS,
});
const RemovedMembershipRow = Schema.Struct({
  id: Ids.MembershipId,
  person_id: Ids.PersonId,
  scope: Access.Scope,
});
const MembershipIdRow = Schema.Struct({ id: Ids.MembershipId, person_id: Ids.PersonId });
const isInviteId = Schema.is(Ids.InviteId);

const membershipOf = (row: typeof MembershipRow.Type): Access.Membership => ({
  id: row.id,
  person: Users.summaryOf(row),
  roleId: row.role_id,
  scope: row.scope,
  createdAt: DateTime.makeUnsafe(row.created_at),
});

const fetch = (where: (sql: SqlClient.SqlClient) => Statement.Fragment) =>
  SqlClient.SqlClient.use(
    (sql) => sql`
      SELECT m.id, m.role_id, m.scope, m.created_at, p.id AS person_id, p.username
      FROM membership m JOIN person p ON p.id = m.person_id
      WHERE ${where(sql)} ORDER BY p.username, m.scope
    `,
  ).pipe(Rows.all(MembershipRow), Effect.map(Arr.map(membershipOf)));

const fetchOne = (membership: Ids.MembershipId) =>
  Effect.flatMap(
    fetch((sql) => sql`m.id = ${membership}`),
    Rows.firstOr(() => NotFound.make({ resource: membership })),
  );

/** Upserts a membership; each person holds at most one role per scope. */
export const put = Effect.fn("Memberships.put")(function* (held: {
  readonly person: Ids.PersonId;
  readonly role: Ids.RoleId;
  readonly scope: Access.Scope;
  readonly now: number;
}) {
  const sql = yield* SqlClient.SqlClient;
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

const inviteOf = (row: typeof InviteRow.Type, now: number): Access.Invite => ({
  id: row.id,
  organisationId: row.organisation_id,
  roleId: row.role_id,
  scope: row.scope,
  createdBy: row.created_by_person_id,
  createdAt: DateTime.makeUnsafe(row.created_at),
  expiresAt: DateTime.makeUnsafe(row.expires_at),
  state: stateOf(row, now),
});

const INVITE_COLUMNS = `id, organisation_id, role_id, scope, created_by_person_id, created_at,
  expires_at, used_at, withdrawn_at`;

const offer = (invite: string, now: number) =>
  SqlClient.SqlClient.use(
    (sql) => sql`
      SELECT i.code_hash, i.role_id, i.scope, i.created_by_person_id, i.expires_at,
        o.name AS organisation_name, r.name AS role_name,
        ${sql.literal(PrincipalLoader.levelColumns("r"))},
        CASE
          WHEN i.scope = ${Access.NODE_SCOPE} THEN NULL
          WHEN i.scope GLOB 'org:*' THEN o.name
          WHEN i.scope GLOB 'project:*' THEN (
            SELECT o.name || ' / ' || p.name FROM project p
            WHERE p.id = substr(i.scope, 9) AND p.deleted_at IS NULL
          )
          ELSE (
            SELECT o.name || ' / ' || p.name || ' / ' || u.name FROM unit u
            JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
            WHERE u.id = substr(i.scope, 6) AND u.deleted_at IS NULL
          )
        END AS scope_name
      FROM invite i
      LEFT JOIN organisation o ON o.id = i.organisation_id AND o.deleted_at IS NULL
      JOIN role r ON r.id = i.role_id AND r.deleted_at IS NULL
      WHERE i.id = ${invite} AND i.used_at IS NULL AND i.withdrawn_at IS NULL
        AND i.expires_at > ${now} AND (i.scope = ${Access.NODE_SCOPE} OR o.id IS NOT NULL)
    `,
  ).pipe(Rows.oneOption(OfferRow), Effect.map(Option.getOrUndefined));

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
        return Arr.filter(all, (membership) => {
          const held = places.get(membership.scope);
          if (target === undefined || held === undefined) return false;
          return held.kind === "node"
            ? target.kind === "node"
            : PermissionMatrix.touches(held, target);
        });
      }),
    );

  const grant: Shape["grant"] = (principal, input) =>
    authorizer.run(
      principal,
      "member.grant",
      { scope: input.scope, role: input.role, resource: input.person },
      Effect.fn("Memberships.grant")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const { resource: person, role, scope } = proof.targets;
        const now = yield* Clock.currentTimeMillis;
        yield* sql`SELECT id FROM person WHERE id = ${person} AND deactivated_at IS NULL`.pipe(
          Rows.orNotFound(person),
        );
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
        return {
          result: yield* fetchOne(id),
          events: rights,
        };
      }),
    );

  const move = Effect.fn("Memberships.move")(function* (
    proof: Authorized<"member.update", ActionTargets["member.update"]>,
  ) {
    const sql = yield* SqlClient.SqlClient;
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
        const sql = yield* SqlClient.SqlClient;
        const { resource } = proof.targets;
        const removed = yield* NodeAdmins.kept(
          sql`
            DELETE FROM membership WHERE id = ${resource}
            RETURNING id, person_id, scope
          `.pipe(Rows.oneOr(RemovedMembershipRow, () => NotFound.make({ resource }))),
        );
        const rights = yield* notifyRights([removed.scope], removed.person_id, resource);
        return { result: undefined, events: rights };
      }),
    );

  const invites: Shape["invites"] = (principal, home) =>
    authorizer.read(
      principal,
      Effect.fn("Memberships.invites")(function* (viewer) {
        const sql = yield* SqlClient.SqlClient;
        yield* viewer.require("invite.list", Roles.targetOf(home));
        const now = yield* Clock.currentTimeMillis;
        const held =
          home === Access.NODE_SCOPE
            ? sql`organisation_id IS NULL`
            : sql`organisation_id = ${home}`;
        const rows = yield* sql`
          SELECT ${sql.literal(INVITE_COLUMNS)} FROM invite
          WHERE ${held} ORDER BY created_at DESC, id DESC
        `.pipe(Rows.all(InviteRow));
        return Arr.map(rows, (row) => inviteOf(row, now));
      }),
    );

  const createInvite: Shape["createInvite"] = (principal, input) =>
    authorizer.run(
      principal,
      "invite.create",
      input,
      Effect.fn("Memberships.createInvite")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const { role, scope } = proof.targets;
        const place = (yield* PrincipalLoader.resolvePlaces([scope])).get(scope);
        if (place === undefined) {
          return yield* NotFound.make({ resource: scope });
        }
        const id = yield* Ids.make("inv");
        const now = yield* Clock.currentTimeMillis;
        const minted = yield* credentials.mint("invite", id);
        const row = yield* sql`
          INSERT INTO invite
            (id, organisation_id, role_id, scope, code_hash, created_by_person_id, created_at,
              expires_at)
          VALUES (${id}, ${place.kind === "node" ? null : place.org}, ${role}, ${scope},
            ${minted.hash},
            ${proof.actor.personId}, ${now}, ${now + INVITE_TTL_MS})
          RETURNING ${sql.literal(INVITE_COLUMNS)}
        `.pipe(Rows.one(InviteRow));
        const created: Access.InviteCreated = {
          invite: inviteOf(row, now),
          code: Redacted.value(minted.secret),
        };
        return { result: created };
      }),
    );

  const previewInvite: Shape["previewInvite"] = Effect.fn("Memberships.previewInvite")(
    function* (code) {
      const now = yield* Clock.currentTimeMillis;
      const row = yield* readDb.read(offer(Credentials.idOf(code), now));
      if (row === undefined || !(yield* credentials.matches("invite", code, row.code_hash))) {
        return yield* InviteInvalid.make({});
      }
      return {
        organisationName: row.organisation_name,
        roleName: row.role_name,
        scope: row.scope,
        scopeName: row.scope_name,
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
    const place = (yield* PrincipalLoader.resolvePlaces([row.scope])).get(row.scope);
    if (place === undefined) {
      return yield* InviteInvalid.make({});
    }
    // Recheck the inviter's current standing and ceiling so demotion or role edits cannot escalate.
    const inviter = yield* PrincipalLoader.loadPerson(row.created_by_person_id);
    if (
      inviter === undefined ||
      !PermissionMatrix.canGrantRoleOnScope(inviter, PrincipalLoader.levelsOf(row), place)
    ) {
      return yield* InviteInvalid.make({});
    }
    return row;
  });

  const spend = Effect.fn("Memberships.spend")(function* (
    invite: Ids.InviteId,
    row: { readonly role_id: Ids.RoleId; readonly scope: Access.Scope },
    person: Ids.PersonId,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
      UPDATE invite SET used_at = ${now}, used_by_person_id = ${person}
      WHERE id = ${invite} AND used_at IS NULL
    `;
    // The role an invite brings replaces the one already held there, the last node admin's too.
    const id = yield* NodeAdmins.kept(put({ person, role: row.role_id, scope: row.scope, now }));
    const rights = yield* notifyRights([row.scope], person, id);
    return {
      result: yield* fetchOne(id),
      events: rights,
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
            Effect.flatMap(verifyInvite(proof.targets.resource, code), (row) =>
              spend(proof.targets.resource, row, proof.actor.personId),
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
          const row = yield* verifyInvite(proof.targets.resource, code);
          const now = yield* Clock.currentTimeMillis;
          yield* Users.insert({
            id: person,
            username: account.username,
            passwordHash,
            now,
          });
          return yield* spend(proof.targets.resource, row, person);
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
        const sql = yield* SqlClient.SqlClient;
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          UPDATE invite SET withdrawn_at = ${now}
          WHERE id = ${proof.targets.resource} AND used_at IS NULL AND withdrawn_at IS NULL
          RETURNING id
        `.pipe(Rows.orNotFound(proof.targets.resource));
        return { result: undefined };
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
  });
});

export const layer = Layer.effect(Memberships, make);
