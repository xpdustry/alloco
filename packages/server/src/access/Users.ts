import { type Events, Ids, type System, type Access } from "@alloco/contract";
import type { HistoryVerbs } from "@alloco/contract/pure";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { NotFound, Conflict } from "#store/Errors.ts";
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
import { type Forbidden } from "./Errors.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";

export const PersonRow = Schema.Struct({
  person_id: Ids.PersonId,
  username: Schema.String,
  node_admin: Schema.Literals([0, 1]),
});

export const summaryOf = (row: typeof PersonRow.Type): Access.PersonSummary => ({
  id: row.person_id,
  username: row.username,
  nodeAdmin: row.node_admin === 1,
});

/** Inserts a new person; usernames must be unique among active (non-deactivated) accounts. */
export const insert = Effect.fn("Users.insert")(function* (person: {
  readonly id: Ids.PersonId;
  readonly username: string;
  readonly passwordHash: string;
  readonly nodeAdmin: boolean;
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
    INSERT INTO person (id, username, password_hash, node_admin, created_at, updated_at)
    VALUES (${person.id}, ${person.username}, ${person.passwordHash},
      ${person.nodeAdmin ? 1 : 0}, ${person.now}, ${person.now})
  `;
  const summary: Access.PersonSummary = {
    id: person.id,
    username: person.username,
    nodeAdmin: person.nodeAdmin,
  };
  return summary;
});

interface Shape {
  readonly list: (
    principal: PrincipalLoader.Principal,
  ) => Effect.Effect<Seen<ReadonlyArray<System.Person>>, ReadFailure<Forbidden | NotFound>>;
  readonly get: (
    principal: PrincipalLoader.Principal,
    person: Ids.PersonId,
  ) => Effect.Effect<Seen<System.Person>, ReadFailure<Forbidden | NotFound>>;
  readonly create: (
    principal: PrincipalLoader.Principal,
    input: {
      readonly username: string;
      readonly password: Redacted.Redacted<string>;
      readonly nodeAdmin: boolean;
    },
    options?: RunOptions,
  ) => Effect.Effect<System.Person, RunFailure<Conflict> | ReadFailure<Forbidden>>;
  readonly update: (
    principal: PrincipalLoader.Principal,
    person: Ids.PersonId,
    input: System.PersonUpdate,
    options?: RunOptions,
  ) => Effect.Effect<System.Person, RunFailure<NotFound | Conflict>>;
  /** Sets a new password for `person` and revokes all of their active sessions. */
  readonly resetPassword: (
    principal: PrincipalLoader.Principal,
    person: Ids.PersonId,
    password: Redacted.Redacted<string>,
    options?: RunOptions,
  ) => Effect.Effect<void, RunFailure<NotFound> | ReadFailure<Forbidden>>;
  /** Revokes all active sessions for `person`; their agent tokens remain active. */
  readonly revokeSessions: (
    principal: PrincipalLoader.Principal,
    person: Ids.PersonId,
    options?: RunOptions,
  ) => Effect.Effect<void, RunFailure<NotFound>>;
}

export class Users extends Context.Service<Users, Shape>()("alloco/access/Users") {}

const PersonListRow = Schema.Struct({
  ...PersonRow.fields,
  disabled_at: Schema.NullOr(Schema.Int),
  created_at: Schema.Int,
  sessions: Schema.Int,
});

const encodeDetail = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean])),
  ),
);

const personOf = (row: typeof PersonListRow.Type): System.Person => ({
  ...summaryOf(row),
  disabled: row.disabled_at !== null,
  createdAt: DateTime.makeUnsafe(row.created_at),
  activeSessionCount: row.sessions,
});

const peopleWhere = (now: number, person?: Ids.PersonId) =>
  SqlClient.SqlClient.use(
    (sql) => sql`
      SELECT p.id AS person_id, p.username, p.node_admin, p.disabled_at, p.created_at,
        (SELECT count(*) FROM session s
          WHERE s.person_id = p.id AND s.revoked_at IS NULL AND s.expires_at > ${now}) AS sessions
      FROM person p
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

const activeAdmins = SqlClient.SqlClient.use(
  (sql) => sql`
    SELECT count(*) AS count FROM person
    WHERE node_admin = 1 AND disabled_at IS NULL AND deactivated_at IS NULL
  `,
).pipe(Rows.count);

/** Appends a node-scoped history entry without an organisation ID. */
export const appendNodeHistory = Effect.fn("Users.appendNodeHistory")(function* (entry: {
  readonly actor: PrincipalLoader.Actor;
  readonly verb: HistoryVerbs.Verb;
  readonly detail: Readonly<Record<string, string | boolean>>;
  readonly at: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const id = yield* Ids.make("aud");
  const detail = yield* Effect.orDie(encodeDetail(entry.detail));
  yield* sql`
    INSERT INTO history_entry (id, at, actor, verb, detail_json)
    VALUES (${id}, ${entry.at}, ${PrincipalLoader.actorKey(entry.actor)}, ${entry.verb}, ${detail})
  `;
  const appended: Events.EventDraft = {
    type: "history.appended",
    at: DateTime.makeUnsafe(entry.at),
    scope: "node",
    resourceId: id,
    revision: null,
    data: { entryId: id },
  };
  return appended;
});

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

const changeOf = (before: System.Person, input: System.PersonUpdate) => {
  const nodeAdmin = input.nodeAdmin ?? before.nodeAdmin;
  const disabled = input.disabled ?? before.disabled;
  const activeAdmin = before.nodeAdmin && !before.disabled;
  return {
    nodeAdmin,
    disabled,
    losesAdmin: activeAdmin && (!nodeAdmin || disabled),
    unchanged: nodeAdmin === before.nodeAdmin && disabled === before.disabled,
    disabling: disabled && !before.disabled,
  };
};

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const credentials = yield* Credentials.Credentials;

  // Verify node-admin permission before running Argon2id so unprivileged callers cannot trigger CPU/memory load.
  const hashAsAdmin = (principal: PrincipalLoader.Principal, password: Redacted.Redacted<string>) =>
    authorizer
      .read(principal, (viewer) => viewer.require("person.create", {}))
      .pipe(Effect.andThen(credentials.hashPassword(password)));

  const signOut = Effect.fn("Users.signOut")(function* (person: Ids.PersonId, now: number) {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE session SET revoked_at = ${now}, user_agent = NULL, ip = NULL
      WHERE person_id = ${person} AND revoked_at IS NULL
    `;
    return yield* authorizer.invalidateAllowances({
      scope: `person:${person}`,
      resourceId: person,
      personId: person,
    });
  });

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

  const create: Shape["create"] = Effect.fn("Users.create")(function* (principal, input, options) {
    const passwordHash = yield* hashAsAdmin(principal, input.password);
    const id = yield* Ids.make("per");
    return yield* authorizer.run(
      principal,
      "person.create",
      {},
      { username: input.username, nodeAdmin: input.nodeAdmin, password: input.password },
      Effect.fn("Users.insertPerson")(function* (proof) {
        const now = yield* Clock.currentTimeMillis;
        yield* insert({
          id,
          username: input.username,
          passwordHash,
          nodeAdmin: input.nodeAdmin,
          now,
        });
        const appended = yield* appendHistory({
          actor: proof.actor,
          verb: "person.created",
          person: id,
          detail: { username: input.username, nodeAdmin: input.nodeAdmin },
          at: now,
        });
        return {
          result: yield* onePerson(now, id),
          events: [appended],
        };
      }),
      options,
    );
  });

  const rightsAfter = Effect.fn("Users.rightsAfter")(function* (
    person: Ids.PersonId,
    disabling: boolean,
    now: number,
  ) {
    const sql = yield* SqlClient.SqlClient;
    if (!disabling) {
      return yield* authorizer.invalidateAllowances({
        scope: `person:${person}`,
        resourceId: person,
        personId: person,
      });
    }
    yield* sql`
      UPDATE token SET revoked_at = ${now} WHERE person_id = ${person} AND revoked_at IS NULL
    `;
    return yield* signOut(person, now);
  });

  const applyUpdate = Effect.fn("Users.applyUpdate")(function* (
    proof: Authorized<"person.update", { readonly resource: Ids.PersonId }, PrincipalLoader.Caller>,
    input: System.PersonUpdate,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const person = proof.targets.resource;
    const now = yield* Clock.currentTimeMillis;
    const before = yield* onePerson(now, person);
    const change = changeOf(before, input);
    if (change.losesAdmin && (yield* activeAdmins) <= 1) {
      return yield* Conflict.make({
        code: "last_node_admin",
        detail: "This is the last active node admin. Make another person a node admin first.",
      });
    }
    if (change.unchanged) return { result: before };
    yield* sql`
      UPDATE person
      SET node_admin = ${change.nodeAdmin ? 1 : 0},
        disabled_at = CASE WHEN ${change.disabled ? 1 : 0} = 1 THEN coalesce(disabled_at, ${now}) END,
        revision = revision + 1, updated_at = ${now}
      WHERE id = ${person}
    `;
    const rights = yield* rightsAfter(person, change.disabling, now);
    const appended = yield* appendHistory({
      actor: proof.actor,
      verb: "person.updated",
      person,
      detail: { nodeAdmin: change.nodeAdmin, disabled: change.disabled },
      at: now,
    });
    const after = yield* onePerson(now, person);
    return { result: after, events: [rights, appended] };
  });

  const update: Shape["update"] = (principal, person, input, options) =>
    authorizer.run(
      principal,
      "person.update",
      { resource: person },
      input,
      (proof) => applyUpdate(proof, input),
      options,
    );

  const resetPassword: Shape["resetPassword"] = Effect.fn("Users.resetPassword")(
    function* (principal, person, password, options) {
      const passwordHash = yield* hashAsAdmin(principal, password);
      return yield* authorizer.run(
        principal,
        "person.resetPassword",
        { resource: person },
        { password },
        Effect.fn("Users.setPassword")(function* (proof) {
          const sql = yield* SqlClient.SqlClient;
          const now = yield* Clock.currentTimeMillis;
          yield* onePerson(now, proof.targets.resource);
          yield* sql`
            UPDATE person
            SET password_hash = ${passwordHash}, revision = revision + 1, updated_at = ${now}
            WHERE id = ${proof.targets.resource}
          `;
          const rights = yield* signOut(proof.targets.resource, now);
          const appended = yield* appendHistory({
            actor: proof.actor,
            verb: "person.passwordReset",
            person: proof.targets.resource,
            detail: {},
            at: now,
          });
          return {
            result: undefined,
            events: [rights, appended],
          };
        }),
        options,
      );
    },
  );

  const revokeSessions: Shape["revokeSessions"] = (principal, person, options) =>
    authorizer.run(
      principal,
      "person.revokeSessions",
      { resource: person },
      {},
      Effect.fn("Users.revokeSessions")(function* (proof) {
        const now = yield* Clock.currentTimeMillis;
        yield* onePerson(now, proof.targets.resource);
        const rights = yield* signOut(proof.targets.resource, now);
        const appended = yield* appendHistory({
          actor: proof.actor,
          verb: "person.signedOut",
          person: proof.targets.resource,
          detail: {},
          at: now,
        });
        return {
          result: undefined,
          events: [rights, appended],
        };
      }),
      options,
    );

  return Users.of({ list, get, create, update, resetPassword, revokeSessions });
});

export const layer = Layer.effect(Users, make);
