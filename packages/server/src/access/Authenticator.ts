import { Access, Ids } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Invalid, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import {
  BootstrapAlreadyCompleted,
  Forbidden,
  InvalidBootstrapToken,
  InvalidCredentials,
  Unauthenticated,
} from "./AccessErrors.ts";
import { asThemselves, Authorizer, rightsChanged } from "./Authorizer.ts";
import * as Credentials from "./Credentials.ts";
import * as Memberships from "./Memberships.ts";
import * as Organisations from "./Organisations.ts";
import * as People from "./People.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";
import type { Principal } from "./PrincipalLoader.ts";

/** Lifetime of a person's session, counted from its sign-in. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Browsers restore session cookies on restart, so an unremembered sign-in also expires here. */
const UNREMEMBERED_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
/** Lifetime of a bootstrap token; a running node rotates it before expiry. */
export const BOOTSTRAP_TTL_MS = 24 * 60 * 60 * 1000;
/** How old a credential's last use may get, so a busy one costs one commit a minute. */
const LAST_USED_EVERY_MS = 60 * 1000;

const isSessionId = Schema.is(Ids.SessionId);
const isTokenId = Schema.is(Ids.TokenId);

type Secret = Redacted.Redacted<string>;

/** What a client says of itself, shown back to the person and never trusted. */
interface ClientInfo {
  readonly userAgent?: string | null;
  readonly ip?: string | null;
}

const printable = (value: string | null | undefined, max: number) =>
  (value ?? "")
    .replace(/\p{Cc}/gu, "")
    .trim()
    .slice(0, max)
    .trim() || null;

const AccountRow = Schema.Struct({
  ...Access.PersonSummary.fields,
  passwordHash: Schema.String,
});

const SessionRow = Schema.Struct({
  ...Access.Session.fields,
  current: Schema.BooleanFromBit,
  createdAt: Schema.DateTimeUtcFromMillis,
  lastSeenAt: Schema.DateTimeUtcFromMillis,
  expiresAt: Schema.DateTimeUtcFromMillis,
});

const BootstrapRow = Schema.Struct({
  isDone: Schema.BooleanFromBit,
  codeHash: Schema.NullOr(Schema.String),
  createdAt: Schema.NullOr(Schema.Int),
});

/** The code that lets in the first account; refused once anyone has one. */
const bootstrapCode = Effect.gen(function* () {
  const sql = yield* ReadSql;
  const state = yield* sql`
    SELECT b.code_hash AS codeHash, b.created_at AS createdAt,
      (b.used_at IS NOT NULL OR EXISTS (SELECT 1 FROM person)) AS isDone
    FROM (SELECT 1) LEFT JOIN bootstrap_token b ON b.singleton = 1
  `.pipe(Rows.one(BootstrapRow));
  return state.isDone ? yield* BootstrapAlreadyCompleted.make({}) : state;
});

const PersonRow = Schema.Struct({ person: Ids.PersonId });

/** Ends a live session of `person`, or anyone's when left out. */
const endSession = Effect.fn("Authenticator.endSession")(function* (
  session: Ids.SessionId,
  person: Ids.PersonId | null,
) {
  const sql = yield* WriteSql;
  const now = yield* Clock.currentTimeMillis;
  const [live] = yield* sql`
    SELECT person_id AS person FROM session
    WHERE id = ${session} AND revoked_at IS NULL AND person_id = coalesce(${person}, person_id)
  `.pipe(Rows.all(PersonRow));
  if (live === undefined) return yield* NotFound.make({ resource: session });
  const [, ...ended] = yield* People.endView(session);
  yield* sql`
    UPDATE session SET revoked_at = ${now}, user_agent = NULL, ip = NULL WHERE id = ${session}
  `;
  const rights = yield* rightsChanged({ scope: `person:${live.person}`, resourceId: session });
  return { result: undefined, events: [rights, ...ended] };
});

export class Authenticator extends Context.Service<Authenticator>()("alloco/access/Authenticator", {
  make: Effect.gen(function* () {
    const authorizer = yield* Authorizer;
    const readDb = yield* ReadDb;
    const credentials = yield* Credentials.Credentials;
    const scope = yield* Effect.scope;
    // Checked for an unknown username, so the time a login takes does not tell who has an account.
    const unguessable = yield* Ids.unprefixed();
    const decoy = yield* credentials.hashPassword(Redacted.make(unguessable));

    /** In the background: the request neither waits for the write nor fails with it. */
    const noteUse = ({ id, kind }: Principal, now: number) =>
      authorizer
        .runSystem("authenticated", "credential.used", { resource: id }, () =>
          WriteSql.use((sql) =>
            kind === "session"
              ? sql`UPDATE session SET last_seen_at = ${now} WHERE id = ${id}`
              : sql`UPDATE token SET last_used_at = ${now} WHERE id = ${id}`,
          ).pipe(Effect.as({ result: undefined })),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("recording a credential's last use failed", cause),
          ),
          Background.forkIn(scope),
        );

    const authenticate = Effect.fn("Authenticator.authenticate")(function* (
      principal: Principal,
      secret: Secret,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const row = yield* readDb.read(PrincipalLoader.standing(principal, now));
      if (
        row === undefined ||
        !(yield* credentials.matches(principal.kind, secret, row.secretHash))
      ) {
        return yield* Unauthenticated.make({});
      }
      // Either way: a clock set back must not hold the next write until it catches up.
      if (row.lastUsedAt === null || Math.abs(now - row.lastUsedAt) >= LAST_USED_EVERY_MS) {
        yield* noteUse(principal, now);
      }
      return principal;
    });

    const authenticateCookie = (secret: Secret) => {
      const id = Credentials.idOf(secret);
      return isSessionId(id)
        ? authenticate({ kind: "session", id }, secret)
        : Unauthenticated.make({});
    };

    const authenticateBearer = (secret: Secret) => {
      const id = Credentials.tokenIdOf(secret);
      return isTokenId(id) ? authenticate({ kind: "token", id }, secret) : Unauthenticated.make({});
    };

    /** The active account `username` names, or the one signed in on `session`, if `password` is its. */
    const verified = Effect.fn("Authenticator.verified")(function* (
      who: { readonly session: Ids.SessionId } | { readonly username: string },
      password: Secret,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const [account] = yield* readDb.read(
        ReadSql.use(
          (sql) => sql`
            SELECT id, username, password_hash AS passwordHash FROM person
            WHERE deactivated_at IS NULL AND disabled_at IS NULL AND password_hash IS NOT NULL
              AND ${
                "username" in who
                  ? sql`username = ${who.username}`
                  : sql`id = (SELECT person_id FROM session
                      WHERE id = ${who.session} AND revoked_at IS NULL AND expires_at > ${now})`
              }
          `,
        ).pipe(Rows.all(AccountRow)),
      );
      const isRight = yield* credentials.verifyPassword(password, account?.passwordHash ?? decoy);
      return isRight ? account : undefined;
    });

    const login = Effect.fn("Authenticator.login")(function* (
      username: string,
      password: Secret,
      client: ClientInfo = {},
      remember: boolean = true,
    ) {
      const account = yield* verified({ username }, password);
      if (account === undefined) return yield* InvalidCredentials.make({});
      const id = yield* Ids.make("ses");
      const minted = yield* credentials.mint("session", id);
      const now = yield* Clock.currentTimeMillis;
      const expiresAt = now + (remember ? SESSION_TTL_MS : UNREMEMBERED_SESSION_TTL_MS);
      yield* authorizer.runSystem(
        "login",
        "session.login",
        { resource: id },
        Effect.fn("Authenticator.openSession")(function* () {
          const sql = yield* WriteSql;
          yield* sql`
            UPDATE session SET user_agent = NULL, ip = NULL
            WHERE expires_at <= ${now} AND (user_agent IS NOT NULL OR ip IS NOT NULL)
          `;
          // The password was verified outside this transaction: it may have been reset since.
          yield* sql`
            INSERT INTO session
              (id, person_id, secret_hash, created_at, last_seen_at, expires_at, user_agent, ip)
            SELECT ${id}, id, ${minted.hash}, ${now}, ${now}, ${expiresAt},
              ${printable(client.userAgent, 512)}, ${printable(client.ip, 64)}
            FROM person
            WHERE id = ${account.id} AND deactivated_at IS NULL AND disabled_at IS NULL
              AND password_hash = ${account.passwordHash}
            RETURNING id
          `.pipe(Rows.ids, Effect.flatMap(Rows.firstOr(() => InvalidCredentials.make({}))));
          return { result: undefined };
        }),
      );
      const person: Access.PersonSummary = { id: account.id, username: account.username };
      return {
        principal: { kind: "session", id } as const,
        person,
        secret: minted.secret,
        expiresAt: DateTime.makeUnsafe(expiresAt),
      };
    });

    /** Asks the person signed in for their password again. */
    const confirmPassword = Effect.fn("Authenticator.confirmPassword")(function* (
      { id }: Extract<Principal, { readonly kind: "session" }>,
      password: Secret,
    ) {
      if ((yield* verified({ session: id }, password)) === undefined) {
        return yield* Invalid.make({
          code: "wrong_password",
          detail: "This is not the password of your account.",
          pointer: "/password",
        });
      }
    });

    const logout = (session: Ids.SessionId) =>
      authorizer.runSystem("logout", "session.revoke", { resource: session }, () =>
        endSession(session, null).pipe(
          Effect.catchTags({ NotFound: () => Effect.succeed({ result: undefined }) }),
        ),
      );

    const listSessions = (principal: Principal) =>
      authorizer.read(
        principal,
        Effect.fn("Authenticator.listSessions")(function* (viewer) {
          const action = "session.list";
          if (viewer.actor.kind !== "person") {
            return yield* Forbidden.make({
              action,
              reason: "Sign in to list your sessions. Tokens do not have sessions.",
              missing: [{ kind: "person" }],
            });
          }
          yield* asThemselves(viewer, action, "Where someone is signed in is theirs alone to see.");
          const sql = yield* ReadSql;
          return yield* sql`
            SELECT id, id = ${principal.id} AS current, created_at AS createdAt,
              last_seen_at AS lastSeenAt, expires_at AS expiresAt, user_agent AS userAgent, ip
            FROM session
            WHERE person_id = ${viewer.actor.personId} AND revoked_at IS NULL
              AND expires_at > ${yield* Clock.currentTimeMillis}
            ORDER BY created_at DESC, id DESC
          `.pipe(Rows.all(SessionRow));
        }),
      );

    /** Ends one of the caller's own sessions. */
    const revokeSession = (principal: Principal, session: Ids.SessionId) =>
      authorizer.run(principal, "session.revoke", { resource: session }, ({ actor }) =>
        endSession(session, actor.personId),
      );

    /** Issues the code that makes the first account, in place of any before. */
    const createBootstrapToken = Effect.gen(function* () {
      yield* readDb.read(bootstrapCode);
      const minted = yield* credentials.mint("bootstrap", "boot");
      yield* authorizer.runSystem(
        "boot",
        "bootstrap.issue",
        {},
        Effect.fn("Authenticator.issueBootstrap")(function* () {
          yield* bootstrapCode;
          const sql = yield* WriteSql;
          yield* sql`
            INSERT INTO bootstrap_token (singleton, code_hash, created_at)
            VALUES (1, ${minted.hash}, ${yield* Clock.currentTimeMillis})
            ON CONFLICT (singleton) DO UPDATE SET
              code_hash = excluded.code_hash, created_at = excluded.created_at
          `;
          return { result: undefined };
        }),
      );
      return minted.secret;
    });

    const verifyBootstrap = Effect.fn("Authenticator.verifyBootstrap")(function* (token: Secret) {
      const { codeHash, createdAt } = yield* bootstrapCode;
      const now = yield* Clock.currentTimeMillis;
      const isGood =
        codeHash !== null &&
        createdAt !== null &&
        now - createdAt < BOOTSTRAP_TTL_MS &&
        (yield* credentials.matches("bootstrap", token, codeHash));
      if (!isGood) return yield* InvalidBootstrapToken.make({});
    });

    /** Makes the first person, a Node Admin, and their organisation, which they own. */
    const bootstrap = Effect.fn("Authenticator.bootstrap")(function* (input: {
      readonly token: Secret;
      readonly username: string;
      readonly password: Secret;
      readonly organisationName: string;
      readonly budget: Access.Budget;
    }) {
      const { budget, organisationName, password, token, username } = input;
      // Refuse a bad code before hashing a password.
      yield* readDb.read(verifyBootstrap(token));
      const passwordHash = yield* credentials.hashPassword(password);
      const person = yield* Ids.make("per");
      const org = yield* Ids.make("org");
      return yield* authorizer.runSystem(
        "bootstrap",
        "bootstrap.complete",
        { org, resource: person },
        Effect.fn("Authenticator.completeBootstrap")(function* () {
          yield* verifyBootstrap(token);
          const sql = yield* WriteSql;
          yield* sql`UPDATE bootstrap_token SET used_at = ${yield* Clock.currentTimeMillis}`;
          yield* People.insert({ id: person, username, passwordHash });
          yield* Organisations.insert({ id: org, name: organisationName, budget });
          yield* Memberships.put({
            person,
            role: Access.NODE_ADMIN_ROLE_ID,
            scope: Access.NODE_SCOPE,
          });
          yield* Memberships.put({
            person,
            role: Access.OWNER_ROLE_ID,
            scope: Access.orgScope(org),
          });
          return { result: { person: { id: person, username }, organisationId: org } };
        }),
      );
    });

    return {
      authenticateCookie,
      authenticateBearer,
      login,
      confirmPassword,
      logout,
      listSessions,
      revokeSession,
      createBootstrapToken,
      bootstrap,
    };
  }),
}) {}

export const layer = Layer.effect(Authenticator, Authenticator.make);
