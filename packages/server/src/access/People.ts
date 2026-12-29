import { type Access, type HistoryVerbs, Ids, System } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { Forbidden } from "./AccessErrors.ts";
import { Authorizer, rightsChanged } from "./Authorizer.ts";
import * as Credentials from "./Credentials.ts";
import { type Actor, actorKey, type Principal } from "./PrincipalLoader.ts";
import * as Writes from "./Writes.ts";

/** How long a view lasts unless ended: long enough to look into something, too short to forget. */
const VIEW_TTL_MS = 60 * 60 * 1000;

const PersonRow = Schema.Struct({
  ...System.Person.fields,
  nodeMembership: Schema.NullOr(
    Schema.fromJsonString(Schema.Struct({ id: Ids.MembershipId, roleId: Ids.RoleId })),
  ),
  disabled: Schema.BooleanFromBit,
  createdAt: Schema.DateTimeUtcFromMillis,
});

const fetch = Effect.fn("People.fetch")(function* (person: Ids.PersonId | null) {
  const sql = yield* ReadSql;
  const now = yield* Clock.currentTimeMillis;
  return yield* sql`
    SELECT p.id, p.username, p.disabled_at IS NOT NULL AS disabled, p.created_at AS createdAt,
      iif(m.id IS NULL, NULL, json_object('id', m.id, 'roleId', m.role_id)) AS nodeMembership,
      (SELECT count(*) FROM session s WHERE s.person_id = p.id AND s.revoked_at IS NULL
        AND s.expires_at > ${now}) AS activeSessionCount
    FROM person p LEFT JOIN membership m ON m.person_id = p.id AND m.scope = 'node'
    WHERE p.deactivated_at IS NULL AND p.id = coalesce(${person}, p.id)
    ORDER BY p.created_at, p.id
  `.pipe(Rows.all(PersonRow));
});

const fetchOne = (id: Ids.PersonId) =>
  Effect.flatMap(
    fetch(id),
    Rows.firstOr(() => NotFound.make({ resource: id })),
  );

export const insert = Effect.fn("People.insert")(function* (person: {
  readonly id: Ids.PersonId;
  readonly username: string;
  readonly passwordHash: string;
}) {
  const sql = yield* WriteSql;
  const { id, passwordHash, username } = person;
  const now = yield* Clock.currentTimeMillis;
  yield* sql`
    INSERT INTO person (id, username, password_hash, created_at, updated_at)
    VALUES (${id}, ${username}, ${passwordHash}, ${now}, ${now})
  `.pipe(Writes.orTaken(`${username} already exists.`));
});

interface Entry {
  readonly actor: Actor;
  readonly verb: HistoryVerbs.Verb;
  readonly detail: Readonly<Record<string, string | boolean>>;
  readonly at?: number;
}

export const appendNodeHistory = (entry: Entry) =>
  Writes.file({ ...entry, home: "node", actor: actorKey(entry.actor) });

const file = (
  actor: Actor,
  verb: HistoryVerbs.Verb,
  person: Ids.PersonId,
  detail: Entry["detail"] = {},
) => appendNodeHistory({ actor, verb, detail: { personId: person, ...detail } });

const rightsOf = (person: Ids.PersonId) =>
  rightsChanged({ scope: `person:${person}`, resourceId: person });

const ViewRow = Schema.Struct({ person: Ids.PersonId, viewing: Schema.NullOr(Ids.PersonId) });

/** Makes a session its own person's again; does nothing if it already is. */
export const endView = Effect.fn("People.endView")(function* (session: Ids.SessionId) {
  const sql = yield* WriteSql;
  const now = yield* Clock.currentTimeMillis;
  const [open] = yield* sql`
    SELECT person_id AS person, iif(viewing_until > ${now}, viewing_person_id, NULL) AS viewing
    FROM session WHERE id = ${session} AND revoked_at IS NULL
  `.pipe(Rows.all(ViewRow));
  yield* sql`
    UPDATE session SET viewing_person_id = NULL, viewing_until = NULL WHERE id = ${session}
  `;
  if (open === undefined) return [];
  const { person, viewing } = open;
  const actor = { kind: "person", personId: person, sessionId: session } as const;
  const ended = viewing === null ? [] : [yield* file(actor, "person.view.ended", viewing)];
  return [yield* rightsOf(person), ...ended];
});

const signOut = Effect.fn("People.signOut")(function* (person: Ids.PersonId) {
  const sql = yield* WriteSql;
  yield* sql`
    UPDATE session SET revoked_at = ${yield* Clock.currentTimeMillis}, user_agent = NULL, ip = NULL
    WHERE person_id = ${person} AND revoked_at IS NULL
  `;
  return yield* rightsOf(person);
});

/** Disabling ends every session and token of the account. */
const setDisabled = Effect.fn("People.setDisabled")(function* (
  person: Ids.PersonId,
  isDisabled: boolean,
) {
  const sql = yield* WriteSql;
  const now = yield* Clock.currentTimeMillis;
  yield* sql`
    UPDATE person SET disabled_at = ${isDisabled ? now : null}, revision = revision + 1,
      updated_at = ${now}
    WHERE id = ${person}
  `;
  if (!isDisabled) return yield* rightsOf(person);
  yield* sql`
    UPDATE token SET revoked_at = ${now} WHERE person_id = ${person} AND revoked_at IS NULL
  `;
  return yield* signOut(person);
});

export class People extends Context.Service<People>()("alloco/access/People", {
  make: Effect.gen(function* () {
    const authorizer = yield* Authorizer;
    const credentials = yield* Credentials.Credentials;

    const list = (principal: Principal) =>
      authorizer.read(principal, (viewer) =>
        Effect.andThen(viewer.require("person.list", {}), fetch(null)),
      );

    /** Hashes only for a caller the write would allow: hashing costs memory and time. */
    const hashFor = (
      principal: Principal,
      check: Access.Check,
      password: Redacted.Redacted<string>,
    ) => Effect.andThen(authorizer.admits(principal, [check]), credentials.hashPassword(password));

    /** A new account holds nothing until it is granted a membership. */
    const create = Effect.fn("People.create")(function* (
      principal: Principal,
      input: { readonly username: string; readonly password: Redacted.Redacted<string> },
    ) {
      const { password, username } = input;
      const check = { action: "person.create", targets: {} } as const;
      const passwordHash = yield* hashFor(principal, check, password);
      const id = yield* Ids.make("per");
      return yield* authorizer.run(
        principal,
        "person.create",
        {},
        Effect.fn("People.insertPerson")(function* ({ actor }) {
          yield* insert({ id, username, passwordHash });
          const filed = yield* file(actor, "person.created", id, { username });
          return { result: yield* fetchOne(id), events: [filed] };
        }),
      );
    });

    const update = (principal: Principal, id: Ids.PersonId, { disabled }: System.PersonUpdate) =>
      authorizer.run(
        principal,
        "person.update",
        { resource: id },
        Effect.fn("People.update")(function* ({ actor }) {
          const before = yield* fetchOne(id);
          if (before.disabled === disabled) return { result: before };
          const rights = yield* Writes.keepingAdmin(setDisabled(id, disabled));
          const filed = yield* file(actor, "person.updated", id, { disabled });
          return { result: yield* fetchOne(id), events: [rights, filed] };
        }),
      );

    /** Ends their sessions too. A new password is a way in as them: it takes all they hold. */
    const resetPassword = Effect.fn("People.resetPassword")(function* (
      principal: Principal,
      id: Ids.PersonId,
      password: Redacted.Redacted<string>,
    ) {
      const targets = { resource: id };
      const check = { action: "person.resetPassword", targets } as const;
      const passwordHash = yield* hashFor(principal, check, password);
      return yield* authorizer.run(
        principal,
        "person.resetPassword",
        targets,
        Effect.fn("People.setPassword")(function* ({ actor }) {
          const sql = yield* WriteSql;
          yield* fetchOne(id);
          yield* sql`
            UPDATE person SET password_hash = ${passwordHash}, revision = revision + 1,
              updated_at = ${yield* Clock.currentTimeMillis}
            WHERE id = ${id}
          `;
          const filed = yield* file(actor, "person.passwordReset", id);
          return { result: undefined, events: [yield* signOut(id), filed] };
        }),
      );
    });

    /** Their agent tokens stay. */
    const revokeSessions = (principal: Principal, id: Ids.PersonId) =>
      authorizer.run(
        principal,
        "person.revokeSessions",
        { resource: id },
        Effect.fn("People.signOutPerson")(function* ({ actor }) {
          yield* fetchOne(id);
          const filed = yield* file(actor, "person.signedOut", id);
          return { result: undefined, events: [yield* signOut(id), filed] };
        }),
      );

    /**
     * Lets the caller's session see the node as `id`, read-only. The caller must hold all they do,
     * now and on every request of the view.
     */
    const view = (principal: Principal, id: Ids.PersonId) =>
      authorizer.run(
        principal,
        "person.view",
        { resource: id },
        Effect.fn("People.openView")(function* ({ action, actor }) {
          const refuse = (reason: string) => Forbidden.make({ action, reason, missing: [] });
          if (actor.kind !== "person") {
            return yield* refuse("Only a signed-in person views as another.");
          }
          if (id === actor.personId) return yield* refuse("This is your own account.");
          const { disabled } = yield* fetchOne(id);
          if (disabled) return yield* refuse("This account is disabled: it sees nothing.");
          const sql = yield* WriteSql;
          const until = (yield* Clock.currentTimeMillis) + VIEW_TTL_MS;
          yield* sql`
            UPDATE session SET viewing_person_id = ${id}, viewing_until = ${until}
            WHERE id = ${actor.sessionId}
          `;
          const filed = yield* file(actor, "person.view.started", id);
          return { result: undefined, events: [yield* rightsOf(actor.personId), filed] };
        }),
      );

    // As the system: the session acts as whoever it views as, who may do nothing with it.
    const stopViewing = (session: Ids.SessionId) =>
      authorizer.runSystem("stop viewing", "person.view", { resource: session }, () =>
        Effect.map(endView(session), (events) => ({ result: undefined, events })),
      );

    return { list, create, update, resetPassword, view, stopViewing, revokeSessions };
  }),
}) {}

export const layer = Layer.effect(People, People.make);
