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
  type RunFailure,
  type RunOptions,
  type Seen,
} from "./Authorizer.ts";
import * as Credentials from "./Credentials.ts";
import { type Forbidden, InviteInvalid } from "./Errors.ts";
import * as PermissionMatrix from "./PermissionMatrix.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";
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
  /** Lists memberships whose scope covers, matches, or lies inside `scope`. */
  readonly list: (
    principal: PrincipalLoader.Principal,
    scope: Access.Scope,
  ) => Effect.Effect<Seen<ReadonlyArray<Access.Membership>>, ReadFailure<Forbidden | NotFound>>;
  /** Returns one membership if the caller owns it or can list members on its scope. */
  readonly get: (
    principal: PrincipalLoader.Principal,
    membership: Ids.MembershipId,
  ) => Effect.Effect<Seen<Access.Membership>, ReadFailure<Forbidden | NotFound>>;
  /** Grants a role on `scope`; enforces the grant ceiling against the caller's own rights there. */
  readonly grant: (
    principal: PrincipalLoader.Principal,
    input: {
      readonly person: Ids.PersonId;
      readonly scope: Access.Scope;
      readonly role: Ids.RoleId;
    },
    options?: RunOptions,
  ) => Effect.Effect<Access.Membership, RunFailure<Conflict | NotFound>>;
  /** Updates a membership's role and/or scope; enforces the grant ceiling on the destination scope. */
  readonly update: (
    principal: PrincipalLoader.Principal,
    membership: Ids.MembershipId,
    change: { readonly scope?: Access.Scope | undefined; readonly role?: Ids.RoleId | undefined },
    options?: RunOptions,
  ) => Effect.Effect<Access.Membership, RunFailure<Conflict | NotFound>>;
  readonly remove: (
    principal: PrincipalLoader.Principal,
    membership: Ids.MembershipId,
    options?: RunOptions,
  ) => Effect.Effect<void, RunFailure<NotFound>>;
  readonly invites: (
    principal: PrincipalLoader.Principal,
    org: Ids.OrgId,
  ) => Effect.Effect<Seen<ReadonlyArray<Access.Invite>>, ReadFailure<Forbidden | NotFound>>;
  /** Creates a single-use invite link valid for seven days. */
  readonly createInvite: (
    principal: PrincipalLoader.Principal,
    input: { readonly scope: Access.Scope; readonly role: Ids.RoleId },
    options?: RunOptions,
  ) => Effect.Effect<Access.InviteCreated, RunFailure<NotFound>>;
  readonly previewInvite: (
    code: Redacted.Redacted<string>,
  ) => Effect.Effect<Access.InvitePreview, InviteInvalid | StoreFailure>;
  /** Accepts an invite for an existing session or creates a new account; `options` applies only to existing accounts. */
  readonly acceptInvite: (
    code: Redacted.Redacted<string>,
    account: Account,
    options?: RunOptions,
  ) => Effect.Effect<
    Access.Membership,
    RunFailure<InviteInvalid | Conflict | NotFound> | CommitFailure
  >;
  readonly withdrawInvite: (
    principal: PrincipalLoader.Principal,
    invite: Ids.InviteId,
    options?: RunOptions,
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
  organisation_id: Ids.OrgId,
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
  organisation_name: Schema.String,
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
      SELECT m.id, m.role_id, m.scope, m.created_at, p.id AS person_id, p.username, p.node_admin
      FROM memberships m JOIN persons p ON p.id = m.person_id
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
    INSERT INTO memberships (id, person_id, role_id, scope, created_at)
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
        r.console_level, r.power_level, r.data_level, r.configuration_level,
        r.network_level, r.access_level,
        CASE
          WHEN i.scope GLOB 'org:*' THEN o.name
          WHEN i.scope GLOB 'project:*' THEN (
            SELECT o.name || ' / ' || p.name FROM projects p
            WHERE p.id = substr(i.scope, 9) AND p.deleted_at IS NULL
          )
          ELSE (
            SELECT o.name || ' / ' || p.name || ' / ' || u.name FROM units u
            JOIN projects p ON p.id = u.project_id AND p.deleted_at IS NULL
            WHERE u.id = substr(i.scope, 6) AND u.deleted_at IS NULL
          )
        END AS scope_name
      FROM invites i
      JOIN organisations o ON o.id = i.organisation_id AND o.deleted_at IS NULL
      JOIN roles r ON r.id = i.role_id AND r.deleted_at IS NULL
      WHERE i.id = ${invite} AND i.used_at IS NULL AND i.withdrawn_at IS NULL
        AND i.expires_at > ${now}
    `,
  ).pipe(Rows.oneOption(OfferRow), Effect.map(Option.getOrUndefined));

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
          return (
            target !== undefined && held !== undefined && PermissionMatrix.touches(held, target)
          );
        });
      }),
    );

  const grant: Shape["grant"] = (principal, input, options) =>
    authorizer.run(
      principal,
      "member.grant",
      { scope: input.scope, role: input.role, resource: input.person },
      {},
      Effect.fn("Memberships.grant")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const { resource: person, role, scope } = proof.targets;
        const now = yield* Clock.currentTimeMillis;
        yield* sql`SELECT id FROM persons WHERE id = ${person} AND deactivated_at IS NULL`.pipe(
          Rows.orNotFound(person),
        );
        const held = yield* sql`
          SELECT id FROM memberships WHERE person_id = ${person} AND scope = ${scope}
        `.pipe(Rows.ids);
        if (held.length > 0) {
          return yield* Conflict.make({
            code: "already_exists",
            detail: `${`${person} on ${scope}`} already exists.`,
          });
        }
        const id = yield* put({ person, role, scope, now });
        const rights = yield* authorizer.invalidateAllowances({
          scope,
          resourceId: id,
          personId: person,
        });
        return {
          result: yield* fetchOne(id),
          events: [rights],
        };
      }),
      options,
    );

  const move = Effect.fn("Memberships.move")(function* (
    proof: Authorized<"member.update", ActionTargets["member.update"]>,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const { resource: membership } = proof.targets;
    const held = yield* sql`
      SELECT scope, role_id FROM memberships WHERE id = ${membership}
    `.pipe(Rows.oneOr(HeldRow, () => NotFound.make({ resource: membership })));
    const scope = proof.targets.scope ?? held.scope;
    const role = proof.targets.role ?? held.role_id;
    const moved = yield* sql`
      UPDATE memberships SET scope = ${scope}, role_id = ${role}
      WHERE id = ${membership}
        AND NOT EXISTS (
          SELECT 1 FROM memberships other
          WHERE other.person_id = memberships.person_id AND other.scope = ${scope}
            AND other.id <> memberships.id
        )
      RETURNING id, person_id
    `.pipe(Rows.oneOption(MembershipIdRow));
    if (Option.isNone(moved)) {
      return yield* Conflict.make({
        code: "already_exists",
        detail: `${`${membership} on ${scope}`} already exists.`,
      });
    }
    const rights = yield* authorizer.invalidateAllowances({
      scope,
      resourceId: membership,
      personId: moved.value.person_id,
    });
    return { result: yield* fetchOne(membership), events: [rights] };
  });

  const update: Shape["update"] = (principal, membership, change, options) =>
    authorizer.run(
      principal,
      "member.update",
      {
        resource: membership,
        ...(change.scope === undefined ? {} : { scope: change.scope }),
        ...(change.role === undefined ? {} : { role: change.role }),
      },
      {},
      (proof) => move(proof),
      options,
    );

  const remove: Shape["remove"] = (principal, membership, options) =>
    authorizer.run(
      principal,
      "member.remove",
      { resource: membership },
      {},
      Effect.fn("Memberships.remove")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const { resource } = proof.targets;
        const removed = yield* sql`
          DELETE FROM memberships WHERE id = ${resource}
          RETURNING id, person_id, scope
        `.pipe(Rows.oneOr(RemovedMembershipRow, () => NotFound.make({ resource })));
        const rights = yield* authorizer.invalidateAllowances({
          scope: removed.scope,
          resourceId: resource,
          personId: removed.person_id,
        });
        return { result: undefined, events: [rights] };
      }),
      options,
    );

  const invites: Shape["invites"] = (principal, org) =>
    authorizer.read(
      principal,
      Effect.fn("Memberships.invites")(function* (viewer) {
        const sql = yield* SqlClient.SqlClient;
        yield* viewer.require("invite.list", { org });
        const now = yield* Clock.currentTimeMillis;
        const rows = yield* sql`
          SELECT ${sql.literal(INVITE_COLUMNS)} FROM invites
          WHERE organisation_id = ${org} ORDER BY created_at DESC, id DESC
        `.pipe(Rows.all(InviteRow));
        return Arr.map(rows, (row) => inviteOf(row, now));
      }),
    );

  const createInvite: Shape["createInvite"] = (principal, input, options) =>
    authorizer.run(
      principal,
      "invite.create",
      input,
      {},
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
          INSERT INTO invites
            (id, organisation_id, role_id, scope, code_hash, created_by_person_id, created_at,
              expires_at)
          VALUES (${id}, ${place.org}, ${role}, ${scope}, ${minted.hash},
            ${proof.actor.personId}, ${now}, ${now + INVITE_TTL_MS})
          RETURNING ${sql.literal(INVITE_COLUMNS)}
        `.pipe(Rows.one(InviteRow));
        const created: Access.InviteCreated = {
          invite: inviteOf(row, now),
          code: Redacted.value(minted.secret),
        };
        return { result: created };
      }),
      options,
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
      UPDATE invites SET used_at = ${now}, used_by_person_id = ${person}
      WHERE id = ${invite} AND used_at IS NULL
    `;
    const id = yield* put({ person, role: row.role_id, scope: row.scope, now });
    const rights = yield* authorizer.invalidateAllowances({
      scope: row.scope,
      resourceId: id,
      personId: person,
    });
    return {
      result: yield* fetchOne(id),
      events: [rights],
    };
  });

  const acceptInvite: Shape["acceptInvite"] = Effect.fn("Memberships.acceptInvite")(
    function* (code, account, options) {
      const invite = Credentials.idOf(code);
      if (!isInviteId(invite)) {
        return yield* InviteInvalid.make({});
      }
      if (account.kind === "existing") {
        return yield* authorizer.run(
          account.principal,
          "invite.accept",
          { resource: invite },
          {},
          (proof) =>
            Effect.flatMap(verifyInvite(proof.targets.resource, code), (row) =>
              spend(proof.targets.resource, row, proof.actor.personId),
            ),
          options,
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
            nodeAdmin: false,
            now,
          });
          return yield* spend(proof.targets.resource, row, person);
        }),
      );
    },
  );

  const withdrawInvite: Shape["withdrawInvite"] = (principal, invite, options) =>
    authorizer.run(
      principal,
      "invite.withdraw",
      { resource: invite },
      {},
      Effect.fn("Memberships.withdrawInvite")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          UPDATE invites SET withdrawn_at = ${now}
          WHERE id = ${proof.targets.resource} AND used_at IS NULL AND withdrawn_at IS NULL
          RETURNING id
        `.pipe(Rows.orNotFound(proof.targets.resource));
        return { result: undefined };
      }),
      options,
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
