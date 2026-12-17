import { Ids, type System, type Access } from "@alloco/contract";
import type { HistoryVerbs } from "@alloco/contract/pure";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import type { CommitFailure } from "#store/Commit.ts";
import { NotFound, Conflict, type Invalid } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

import { append } from "./AccessHistory.ts";
import {
  Authorizer,
  type ReadFailure,
  rightsChanged,
  type RunFailure,
  type Seen,
} from "./Authorizer.ts";
import * as Credentials from "./Credentials.ts";
import { Forbidden } from "./Errors.ts";
import * as NodeAdmins from "./NodeAdmins.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";

export const PersonRow = Schema.Struct({
  person_id: Ids.PersonId,
  username: Schema.String,
});

export const summaryOf = (row: typeof PersonRow.Type): Access.PersonSummary => ({
  id: row.person_id,
  username: row.username,
});

/** Inserts a new person; usernames must be unique among active (non-deactivated) accounts. */
export const insert = Effect.fn("Users.insert")(function* (person: {
  readonly id: Ids.PersonId;
  readonly username: string;
  readonly passwordHash: string;
  readonly now: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const taken = yield* sql`
    SELECT id FROM person WHERE username = ${person.username} AND deactivated_at IS NULL
  `.pipe(Rows.ids);
  if (taken.length > 0) {
    return yield* Conflict.make({
      code: "already_exists",
      detail: `${person.username} already exists.`,
    });
  }
  yield* sql`
    INSERT INTO person (id, username, password_hash, created_at, updated_at)
    VALUES (${person.id}, ${person.username}, ${person.passwordHash}, ${person.now}, ${person.now})
  `;
  const summary: Access.PersonSummary = { id: person.id, username: person.username };
  return summary;
});

type PeopleReadFailure = ReadFailure<Forbidden | NotFound>;

interface Shape {
  readonly list: (
    principal: PrincipalLoader.Principal,
  ) => Effect.Effect<Seen<ReadonlyArray<System.Person>>, PeopleReadFailure>;
  readonly get: (
    principal: PrincipalLoader.Principal,
    person: Ids.PersonId,
  ) => Effect.Effect<Seen<System.Person>, PeopleReadFailure>;
  /** A new account that holds nothing until it is granted a membership. */
  readonly create: (
    principal: PrincipalLoader.Principal,
    input: { readonly username: string; readonly password: Redacted.Redacted<string> },
  ) => Effect.Effect<System.Person, RunFailure<Conflict | Invalid>>;
  /** Disables or re-enables `person`; disabling ends every session and token they had. */
  readonly update: (
    principal: PrincipalLoader.Principal,
    person: Ids.PersonId,
    input: System.PersonUpdate,
  ) => Effect.Effect<System.Person, RunFailure<NotFound | Conflict | Invalid>>;
  /**
   * Sets a new password for `person` and revokes all of their active sessions. A new password is
   * a way in as them, so the caller must cover everything they hold.
   */
  readonly resetPassword: (
    principal: PrincipalLoader.Principal,
    person: Ids.PersonId,
    password: Redacted.Redacted<string>,
  ) => Effect.Effect<void, RunFailure<NotFound | Invalid>>;
  /**
   * Lets the caller's session see the node as `person`, read-only, for `VIEW_TTL_MS`. The caller
   * must cover everything they hold, then and on every request of the view.
   */
  readonly view: (
    principal: PrincipalLoader.Principal,
    person: Ids.PersonId,
  ) => Effect.Effect<void, RunFailure<NotFound | Forbidden>>;
  /** Makes a session its own person's again; does nothing if it already is. */
  readonly stopViewing: (session: Ids.SessionId) => Effect.Effect<void, CommitFailure>;
  /** Revokes all active sessions for `person`; their agent tokens remain active. */
  readonly revokeSessions: (
    principal: PrincipalLoader.Principal,
    person: Ids.PersonId,
  ) => Effect.Effect<void, RunFailure<NotFound | Invalid>>;
}

export class Users extends Context.Service<Users, Shape>()("alloco/access/Users") {}

/** How long a view lasts unless ended: long enough to look into something, too short to forget. */
const VIEW_TTL_MS = 60 * 60 * 1000;

const PersonListRow = Schema.Struct({
  ...PersonRow.fields,
  node_membership_id: Schema.NullOr(Ids.MembershipId),
  node_role_id: Schema.NullOr(Ids.RoleId),
  disabled_at: Schema.NullOr(Schema.Int),
  created_at: Schema.Int,
  sessions: Schema.Int,
});

const personOf = (row: typeof PersonListRow.Type): System.Person => ({
  ...summaryOf(row),
  nodeMembership:
    row.node_membership_id === null || row.node_role_id === null
      ? null
      : { id: row.node_membership_id, roleId: row.node_role_id },
  disabled: row.disabled_at !== null,
  createdAt: DateTime.makeUnsafe(row.created_at),
  activeSessionCount: row.sessions,
});

const OpenViewRow = Schema.Struct({ person_id: Ids.PersonId, viewing_person_id: Ids.PersonId });

const peopleWhere = (now: number, person?: Ids.PersonId) =>
  SqlClient.SqlClient.use(
    (sql) => sql`
      SELECT p.id AS person_id, p.username, p.disabled_at, p.created_at,
        m.id AS node_membership_id, m.role_id AS node_role_id,
        (SELECT count(*) FROM session s
          WHERE s.person_id = p.id AND s.revoked_at IS NULL AND s.expires_at > ${now}) AS sessions
      FROM person p
      LEFT JOIN membership m ON m.person_id = p.id AND m.scope = 'node'
      WHERE p.deactivated_at IS NULL AND ${person === undefined ? sql`1 = 1` : sql`p.id = ${person}`}
      ORDER BY p.created_at, p.id
    `,
  ).pipe(
    Rows.all(PersonListRow),
    Effect.map((rows) => rows.map(personOf)),
  );

const onePerson = (now: number, person: Ids.PersonId) =>
  Effect.flatMap(
    peopleWhere(now, person),
    Rows.firstOr(() => NotFound.make({ resource: person })),
  );

export const appendNodeHistory = (entry: {
  readonly actor: PrincipalLoader.Actor;
  readonly verb: HistoryVerbs.Verb;
  readonly detail: Readonly<Record<string, string | boolean>>;
  readonly at: number;
}) => append({ ...entry, home: "node", actor: PrincipalLoader.actorKey(entry.actor) });

const appendHistory = (entry: {
  readonly actor: PrincipalLoader.Actor;
  readonly verb: HistoryVerbs.Verb;
  readonly person: Ids.PersonId;
  readonly detail: Readonly<Record<string, string | boolean>>;
  readonly at: number;
}) =>
  appendNodeHistory({
    actor: entry.actor,
    verb: entry.verb,
    detail: { personId: entry.person, ...entry.detail },
    at: entry.at,
  });

const rightsOf = (person: Ids.PersonId) =>
  rightsChanged({ scope: `person:${person}`, resourceId: person });

/** Files that `session` stopped viewing as someone, if it still was; its person is told by the caller. */
export const endView = Effect.fn("Users.endView")(function* (session: Ids.SessionId, now: number) {
  const sql = yield* SqlClient.SqlClient;
  const open = yield* sql`
    SELECT person_id, viewing_person_id FROM session
    WHERE id = ${session} AND viewing_until > ${now} AND revoked_at IS NULL
  `.pipe(Rows.all(OpenViewRow));
  yield* sql`
    UPDATE session SET viewing_person_id = NULL, viewing_until = NULL WHERE id = ${session}
  `;
  return yield* Effect.forEach(
    open,
    (view) =>
      appendHistory({
        actor: { kind: "person", personId: view.person_id, sessionId: session },
        verb: "person.view.ended",
        person: view.viewing_person_id,
        detail: {},
        at: now,
      }),
    { concurrency: 1 },
  );
});

const signOut = Effect.fn("Users.signOut")(function* (person: Ids.PersonId, now: number) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE session SET revoked_at = ${now}, user_agent = NULL, ip = NULL
    WHERE person_id = ${person} AND revoked_at IS NULL
  `;
  return yield* rightsOf(person);
});

const disable = Effect.fn("Users.disable")(function* (person: Ids.PersonId, now: number) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE person
    SET disabled_at = coalesce(disabled_at, ${now}), revision = revision + 1, updated_at = ${now}
    WHERE id = ${person}
  `;
  yield* sql`
    UPDATE token SET revoked_at = ${now} WHERE person_id = ${person} AND revoked_at IS NULL
  `;
  return yield* signOut(person, now);
});

const enable = Effect.fn("Users.enable")(function* (person: Ids.PersonId, now: number) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE person SET disabled_at = NULL, revision = revision + 1, updated_at = ${now}
    WHERE id = ${person}
  `;
  return yield* rightsOf(person);
});

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const credentials = yield* Credentials.Credentials;

  // Refuse callers the write would refuse before running Argon2id, so they cannot trigger CPU/memory load.
  const hashFor = (
    principal: PrincipalLoader.Principal,
    check: Access.Check,
    password: Redacted.Redacted<string>,
  ) =>
    authorizer.admits(principal, [check]).pipe(Effect.andThen(credentials.hashPassword(password)));

  const list: Shape["list"] = (principal) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.require("person.list", {}),
        Effect.flatMap(Clock.currentTimeMillis, (now) => peopleWhere(now)),
      ),
    );

  const get: Shape["get"] = (principal, person) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.require("person.list", {}),
        Effect.flatMap(Clock.currentTimeMillis, (now) => onePerson(now, person)),
      ),
    );

  const create: Shape["create"] = Effect.fn("Users.create")(function* (principal, input) {
    const passwordHash = yield* hashFor(
      principal,
      { action: "person.create", targets: {} },
      input.password,
    );
    const id = yield* Ids.make("per");
    return yield* authorizer.run(
      principal,
      "person.create",
      {},
      Effect.fn("Users.insertPerson")(function* (proof) {
        const now = yield* Clock.currentTimeMillis;
        yield* insert({ id, username: input.username, passwordHash, now });
        const appended = yield* appendHistory({
          actor: proof.actor,
          verb: "person.created",
          person: id,
          detail: { username: input.username },
          at: now,
        });
        return { result: yield* onePerson(now, id), events: [appended] };
      }),
    );
  });

  const update: Shape["update"] = (principal, person, input) =>
    authorizer.run(
      principal,
      "person.update",
      { resource: person },
      Effect.fn("Users.update")(function* (proof) {
        const target = proof.targets.resource;
        const now = yield* Clock.currentTimeMillis;
        const before = yield* onePerson(now, target);
        if (before.disabled === input.disabled) return { result: before };
        const rights = input.disabled
          ? yield* NodeAdmins.kept(disable(target, now))
          : yield* enable(target, now);
        const appended = yield* appendHistory({
          actor: proof.actor,
          verb: "person.updated",
          person: target,
          detail: { disabled: input.disabled },
          at: now,
        });
        return { result: yield* onePerson(now, target), events: [rights, appended] };
      }),
    );

  const resetPassword: Shape["resetPassword"] = Effect.fn("Users.resetPassword")(
    function* (principal, person, password) {
      const passwordHash = yield* hashFor(
        principal,
        { action: "person.resetPassword", targets: { resource: person } },
        password,
      );
      return yield* authorizer.run(
        principal,
        "person.resetPassword",
        { resource: person },
        Effect.fn("Users.setPassword")(function* (proof) {
          const sql = yield* SqlClient.SqlClient;
          const target = proof.targets.resource;
          const now = yield* Clock.currentTimeMillis;
          yield* onePerson(now, target);
          yield* sql`
            UPDATE person
            SET password_hash = ${passwordHash}, revision = revision + 1, updated_at = ${now}
            WHERE id = ${target}
          `;
          const rights = yield* signOut(target, now);
          const appended = yield* appendHistory({
            actor: proof.actor,
            verb: "person.passwordReset",
            person: target,
            detail: {},
            at: now,
          });
          return { result: undefined, events: [rights, appended] };
        }),
      );
    },
  );

  const revokeSessions: Shape["revokeSessions"] = (principal, person) =>
    authorizer.run(
      principal,
      "person.revokeSessions",
      { resource: person },
      Effect.fn("Users.signOutPerson")(function* (proof) {
        const target = proof.targets.resource;
        const now = yield* Clock.currentTimeMillis;
        yield* onePerson(now, target);
        const rights = yield* signOut(target, now);
        const appended = yield* appendHistory({
          actor: proof.actor,
          verb: "person.signedOut",
          person: target,
          detail: {},
          at: now,
        });
        return { result: undefined, events: [rights, appended] };
      }),
    );

  const view: Shape["view"] = (principal, person) =>
    authorizer.run(
      principal,
      "person.view",
      { resource: person },
      Effect.fn("Users.openView")(function* ({ action, actor, targets }) {
        const refuse = (reason: string) => Forbidden.make({ action, reason, missing: [] });
        if (actor.kind !== "person")
          return yield* refuse("Only a signed-in person views as another.");
        const target = targets.resource;
        if (target === actor.personId) return yield* refuse("This is your own account.");
        const sql = yield* SqlClient.SqlClient;
        const now = yield* Clock.currentTimeMillis;
        const { disabled } = yield* onePerson(now, target);
        if (disabled) return yield* refuse("This account is disabled: it sees nothing.");
        yield* sql`
          UPDATE session
          SET viewing_person_id = ${target}, viewing_until = ${now + VIEW_TTL_MS}
          WHERE id = ${actor.sessionId}
        `;
        const rights = yield* rightsOf(actor.personId);
        const appended = yield* appendHistory({
          actor,
          verb: "person.view.started",
          person: target,
          detail: {},
          at: now,
        });
        return { result: undefined, events: [rights, appended] };
      }),
    );

  // As the system: the session acts as whoever it views as, who may do nothing with it.
  const stopViewing: Shape["stopViewing"] = (session) =>
    authorizer.runSystem(
      "stop viewing",
      "person.view",
      { resource: session },
      Effect.fn("Users.stopViewing")(function* (proof) {
        const now = yield* Clock.currentTimeMillis;
        const sql = yield* SqlClient.SqlClient;
        const owner = yield* sql`
          SELECT person_id AS id FROM session WHERE id = ${proof.targets.resource}
        `.pipe(Rows.all(Schema.Struct({ id: Ids.PersonId })));
        const ended = yield* endView(session, now);
        const rights = yield* Effect.forEach(owner, ({ id }) => rightsOf(id), { concurrency: 1 });
        return { result: undefined, events: [...rights, ...ended] };
      }),
    );

  return Users.of({
    list,
    get,
    create,
    update,
    resetPassword,
    view,
    stopViewing,
    revokeSessions,
  });
});

export const layer = Layer.effect(Users, make);
