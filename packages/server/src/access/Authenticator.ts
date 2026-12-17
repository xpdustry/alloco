import { Access, Ids } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as LockOrder from "#locks/LockOrder.ts";
import type { CommitFailure } from "#store/Commit.ts";
import { type StoreFailure, NotFound, type Conflict } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";

import {
  type Authorized,
  Authorizer,
  type ReadFailure,
  type RunFailure,
  type Seen,
  rightsChanged,
} from "./Authorizer.ts";
import * as Credentials from "./Credentials.ts";
import {
  BootstrapAlreadyCompleted,
  Forbidden,
  InvalidBootstrapToken,
  InvalidCredentials,
  Unauthenticated,
} from "./Errors.ts";
import * as Memberships from "./Memberships.ts";
import * as Organisations from "./Organisations.ts";
import * as Policy from "./Policy.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";
import type { ActionTargets } from "./Targets.ts";
import * as Users from "./Users.ts";

/** Self-reported client metadata shown back to the user; never used for security decisions. */
interface ClientInfo {
  readonly userAgent?: string | null;
  readonly ip?: string | null;
}

/** Authenticated session; the secret is set in an `HttpOnly` cookie and never stored in plaintext. */
interface Session {
  readonly principal: Extract<PrincipalLoader.Principal, { readonly kind: "session" }>;
  readonly person: Access.PersonSummary;
  readonly secret: Redacted.Redacted<string>;
  readonly expiresAt: DateTime.Utc;
}

/**
 * Authenticates credentials into principals using local password accounts; designed so an external
 * identity provider can replace it without affecting the authorizer.
 */
interface Shape {
  readonly authenticateCookie: (
    secret: Redacted.Redacted<string>,
  ) => Effect.Effect<PrincipalLoader.Principal, Unauthenticated | StoreFailure>;
  readonly authenticateBearer: (
    secret: Redacted.Redacted<string>,
  ) => Effect.Effect<PrincipalLoader.Principal, Unauthenticated | StoreFailure>;
  readonly login: (
    username: string,
    password: Redacted.Redacted<string>,
    client?: ClientInfo,
  ) => Effect.Effect<Session, InvalidCredentials | CommitFailure>;
  readonly logout: (session: Ids.SessionId) => Effect.Effect<void, CommitFailure>;
  /** Lists the caller's active sessions, newest first; tokens cannot list sessions. */
  readonly listSessions: (
    principal: PrincipalLoader.Principal,
  ) => Effect.Effect<Seen<ReadonlyArray<Access.Session>>, ReadFailure<Forbidden>>;
  /** Revokes one of the caller's own sessions. */
  readonly revokeSession: (
    principal: PrincipalLoader.Principal,
    session: Ids.SessionId,
  ) => Effect.Effect<void, RunFailure<NotFound>>;
  /** Issues a single-use bootstrap token for creating the first account; fails once any person exists. */
  readonly createBootstrapToken: Effect.Effect<
    Redacted.Redacted<string>,
    BootstrapAlreadyCompleted | CommitFailure
  >;
  /**
   * Consumes the bootstrap token to create the first person, a Node Admin on the node, and their
   * organisation with its Owner membership.
   */
  readonly bootstrap: (input: {
    readonly token: Redacted.Redacted<string>;
    readonly username: string;
    readonly password: Redacted.Redacted<string>;
    readonly organisationName: string;
    readonly budget: Access.Budget;
  }) => Effect.Effect<
    { readonly person: Access.PersonSummary; readonly organisationId: Ids.OrgId },
    BootstrapAlreadyCompleted | InvalidBootstrapToken | Conflict | CommitFailure
  >;
  /**
   * Node-local recovery: sets a new password for a person, re-enables the account if disabled,
   * makes them a Node Admin on the node, and revokes all active sessions.
   */
  readonly resetAdminPassword: (input: {
    readonly username: string;
    readonly newPassword: Redacted.Redacted<string>;
  }) => Effect.Effect<void, NotFound | CommitFailure>;
}

export class Authenticator extends Context.Service<Authenticator, Shape>()(
  "alloco/access/Authenticator",
) {}

const IdRow = Schema.Struct({ id: Schema.String });

/** Lifetime of a person's session, counted from its sign-in. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Lifetime of a bootstrap token; a running node rotates it before expiry. */
export const BOOTSTRAP_TTL_MS = 24 * 60 * 60 * 1000;
/** How stale a credential's last use may get, so a busy one costs one commit a minute, not one a request. */
const LAST_USED_EVERY_MS = 60 * 1000;

const isSessionId = Schema.is(Ids.SessionId);
const isTokenId = Schema.is(Ids.TokenId);

const AccountRow = Schema.Struct({ password_hash: Schema.String, ...Users.PersonRow.fields });
const BootstrapRow = Schema.Struct({
  persons: Schema.Int,
  code_hash: Schema.NullOr(Schema.String),
  created_at: Schema.NullOr(Schema.Int),
  used_at: Schema.NullOr(Schema.Int),
});
const SessionRow = Schema.Struct({
  id: Ids.SessionId,
  created_at: Schema.Int,
  last_seen_at: Schema.Int,
  expires_at: Schema.Int,
  user_agent: Schema.NullOr(Schema.String),
  ip: Schema.NullOr(Schema.String),
});

const USER_AGENT_MAX = 512;
const IP_MAX = 64;
const isPrintable = (char: string) => {
  const code = char.charCodeAt(0);
  return code >= 0x20 && (code < 0x7f || code > 0x9f);
};

const bounded = (value: string | null | undefined, max: number) => {
  const clean = Array.from(value ?? "")
    .filter(isPrintable)
    .join("")
    .trim()
    .slice(0, max)
    .trim();
  return clean === "" ? null : clean;
};

const bootstrapState = SqlClient.SqlClient.use(
  (sql) => sql`
    SELECT (SELECT count(*) FROM person) AS persons,
      (SELECT code_hash FROM bootstrap_token WHERE singleton = 1) AS code_hash,
      (SELECT created_at FROM bootstrap_token WHERE singleton = 1) AS created_at,
      (SELECT used_at FROM bootstrap_token WHERE singleton = 1) AS used_at
  `,
).pipe(
  Rows.one(BootstrapRow),
  Effect.map((state) => ({
    completed: state.persons > 0 || state.used_at !== null,
    codeHash: state.code_hash,
    createdAt: state.created_at,
  })),
);

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const credentials = yield* Credentials.Credentials;
  // Hash against a decoy when the username is unknown so login timing does not leak account existence.
  const unguessable = yield* Ids.unprefixed();
  const decoy = yield* credentials.hashPassword(Redacted.make(unguessable));

  const scope = yield* Effect.scope;
  const notedAt = new Map<string, number>();

  const recordUse = (principal: PrincipalLoader.Principal, now: number) =>
    authorizer.runSystem("authenticated", "credential.used", { resource: principal.id }, () =>
      SqlClient.SqlClient.use((sql) =>
        principal.kind === "session"
          ? sql`UPDATE session SET last_seen_at = ${now} WHERE id = ${principal.id}`
          : sql`UPDATE token SET last_used_at = ${now} WHERE id = ${principal.id}`,
      ).pipe(Effect.as({ result: undefined })),
    );

  /** Runs in the background: the request neither waits for the write nor fails with it. */
  const noteUse = (principal: PrincipalLoader.Principal, now: number) =>
    Effect.suspend(() => {
      const last = notedAt.get(principal.id);
      // Either way: a clock set back must not hold the next write until it catches up.
      if (last !== undefined && Math.abs(now - last) < LAST_USED_EVERY_MS) return Effect.void;
      notedAt.set(principal.id, now);
      return recordUse(principal, now).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("recording a credential's last use failed", cause),
        ),
        LockOrder.detached,
        Effect.forkIn(scope),
        Effect.asVoid,
      );
    });

  const authenticate = Effect.fn("Authenticator.authenticate")(function* (
    principal: PrincipalLoader.Principal,
    secret: Redacted.Redacted<string>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const row = yield* readDb.read(PrincipalLoader.standing(principal, now));
    const genuine =
      row !== undefined && (yield* credentials.matches(principal.kind, secret, row.secret_hash));
    if (!genuine) {
      return yield* Unauthenticated.make({});
    }
    yield* noteUse(principal, now);
    return principal;
  });

  const authenticateCookie: Shape["authenticateCookie"] = (secret) => {
    const id = Credentials.idOf(secret);
    return isSessionId(id)
      ? authenticate({ kind: "session", id }, secret)
      : Effect.fail(Unauthenticated.make({}));
  };

  const authenticateBearer: Shape["authenticateBearer"] = (secret) => {
    const id = Credentials.tokenIdOf(secret);
    return isTokenId(id)
      ? authenticate({ kind: "token", id }, secret)
      : Effect.fail(Unauthenticated.make({}));
  };

  /**
   * Clears client metadata from expired sessions; runs only inside write transactions because
   * `listSessions` uses a read-only connection.
   */
  const scrubExpired = (now: number) =>
    SqlClient.SqlClient.use(
      (sql) => sql`
        UPDATE session SET user_agent = NULL, ip = NULL
        WHERE expires_at <= ${now} AND (user_agent IS NOT NULL OR ip IS NOT NULL)
      `,
    );

  const login: Shape["login"] = Effect.fn("Authenticator.login")(function* (
    username,
    password,
    client = {},
  ) {
    const account = yield* readDb.read(
      SqlClient.SqlClient.use(
        (sql) => sql`
          SELECT id AS person_id, username, password_hash FROM person
          WHERE username = ${username} AND deactivated_at IS NULL AND disabled_at IS NULL
            AND password_hash IS NOT NULL
        `,
      ).pipe(Rows.oneOption(AccountRow), Effect.map(Option.getOrUndefined)),
    );
    const verified = yield* credentials.verifyPassword(password, account?.password_hash ?? decoy);
    if (account === undefined || !verified) {
      return yield* InvalidCredentials.make({});
    }
    const id = yield* Ids.make("ses");
    const minted = yield* credentials.mint("session", id);
    const now = yield* Clock.currentTimeMillis;
    const expiresAt = now + SESSION_TTL_MS;
    const userAgent = bounded(client.userAgent, USER_AGENT_MAX);
    const ip = bounded(client.ip, IP_MAX);
    yield* authorizer.runSystem(
      "login",
      "session.login",
      { resource: id },
      Effect.fn("Authenticator.openSession")(function* (proof) {
        // Re-check password_hash inside the write transaction because password verification ran outside it.
        const sql = yield* SqlClient.SqlClient;
        yield* scrubExpired(now);
        yield* sql`
          INSERT INTO session (
            id, person_id, secret_hash, created_at, last_seen_at, expires_at, user_agent, ip
          )
          SELECT ${proof.targets.resource}, id, ${minted.hash}, ${now}, ${now}, ${expiresAt},
            ${userAgent}, ${ip}
          FROM person
          WHERE id = ${account.person_id} AND deactivated_at IS NULL AND disabled_at IS NULL
            AND password_hash = ${account.password_hash}
          RETURNING id
        `.pipe(Rows.oneOr(IdRow, () => InvalidCredentials.make({})));
        return { result: undefined };
      }),
    );
    const session: Session = {
      principal: { kind: "session", id },
      person: Users.summaryOf(account),
      secret: minted.secret,
      expiresAt: DateTime.makeUnsafe(expiresAt),
    };
    return session;
  });

  const endSession = Effect.fn("Authenticator.endSession")(function* (
    proof: Authorized<"session.revoke", ActionTargets["session.revoke"]>,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const session = proof.targets.resource;
    const owner =
      proof.actor.kind === "system" ? sql`1 = 1` : sql`person_id = ${proof.actor.personId}`;
    const now = yield* Clock.currentTimeMillis;
    yield* scrubExpired(now);
    const ended = yield* Users.endView(session, now);
    const found = yield* sql`
      UPDATE session SET revoked_at = ${now}, user_agent = NULL, ip = NULL
      WHERE id = ${session} AND revoked_at IS NULL AND ${owner}
      RETURNING id, person_id
    `.pipe(Rows.oneOption(Schema.Struct({ id: Ids.SessionId, person_id: Ids.PersonId })));
    if (Option.isNone(found)) {
      return undefined;
    }
    const revoked = found.value;
    return [
      yield* rightsChanged({
        scope: `person:${revoked.person_id}`,
        resourceId: session,
      }),
      ...ended,
    ];
  });

  const logout: Shape["logout"] = (session) =>
    authorizer.runSystem("logout", "session.revoke", { resource: session }, (proof) =>
      Effect.map(endSession(proof), (rights) => ({
        result: undefined,
        events: rights ?? [],
      })),
    );

  const listSessions: Shape["listSessions"] = (principal) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        if (viewer.actor.kind !== "person") {
          return yield* Forbidden.make({
            action: "session.list",
            reason: "Sign in to list your sessions. Tokens do not have sessions.",
            missing: [{ kind: "person" }],
          });
        }
        yield* Policy.asThemselves(
          viewer,
          "session.list",
          "Where someone is signed in is theirs alone to see.",
        );
        const now = yield* Clock.currentTimeMillis;
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql`
          SELECT id, created_at, last_seen_at, expires_at, user_agent, ip FROM session
          WHERE person_id = ${viewer.actor.personId} AND revoked_at IS NULL
            AND expires_at > ${now}
          ORDER BY created_at DESC, id DESC
        `.pipe(Rows.all(SessionRow));
        return rows.map((row): Access.Session => ({
          id: row.id,
          current: principal.kind === "session" && principal.id === row.id,
          createdAt: DateTime.makeUnsafe(row.created_at),
          lastSeenAt: DateTime.makeUnsafe(row.last_seen_at),
          expiresAt: DateTime.makeUnsafe(row.expires_at),
          userAgent: row.user_agent,
          ip: row.ip,
        }));
      }),
    );

  const revokeSession: Shape["revokeSession"] = (principal, session) =>
    authorizer.run(
      principal,
      "session.revoke",
      { resource: session },
      Effect.fn("Authenticator.revokeSession")(function* (proof) {
        const rights = yield* endSession(proof);
        if (rights === undefined) {
          return yield* NotFound.make({ resource: session });
        }
        return { result: undefined, events: rights };
      }),
    );

  const createBootstrapToken: Shape["createBootstrapToken"] = Effect.gen(function* () {
    const existing = yield* readDb.read(bootstrapState);
    if (existing.completed) {
      return yield* BootstrapAlreadyCompleted.make({});
    }
    const minted = yield* credentials.mint("bootstrap", "boot");
    yield* authorizer.runSystem(
      "boot",
      "bootstrap.issue",
      {},
      Effect.fn("Authenticator.issueBootstrap")(function* () {
        if ((yield* bootstrapState).completed) {
          return yield* BootstrapAlreadyCompleted.make({});
        }
        const now = yield* Clock.currentTimeMillis;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO bootstrap_token (singleton, code_hash, created_at)
          VALUES (1, ${minted.hash}, ${now})
          ON CONFLICT (singleton) DO UPDATE SET
            code_hash = excluded.code_hash, created_at = excluded.created_at
        `;
        return { result: undefined };
      }),
    );
    return minted.secret;
  });

  /** Rejects a completed bootstrap, or a wrong/expired token without distinguishing between wrong and expired. */
  const verifyBootstrap = Effect.fn("Authenticator.verifyBootstrap")(function* (
    token: Redacted.Redacted<string>,
  ) {
    const state = yield* bootstrapState;
    if (state.completed) {
      return yield* BootstrapAlreadyCompleted.make({});
    }
    const now = yield* Clock.currentTimeMillis;
    const fresh = state.createdAt !== null && now - state.createdAt < BOOTSTRAP_TTL_MS;
    const genuine =
      fresh &&
      state.codeHash !== null &&
      (yield* credentials.matches("bootstrap", token, state.codeHash));
    if (!genuine) {
      return yield* InvalidBootstrapToken.make({});
    }
  });

  const bootstrap: Shape["bootstrap"] = Effect.fn("Authenticator.bootstrap")(function* (input) {
    // Reject invalid bootstrap tokens before running Argon2id.
    yield* readDb.read(verifyBootstrap(input.token));
    const passwordHash = yield* credentials.hashPassword(input.password);
    const person = yield* Ids.make("per");
    const organisation = yield* Ids.make("org");
    return yield* authorizer.runSystem(
      "bootstrap",
      "bootstrap.complete",
      { org: organisation, resource: person },
      Effect.fn("Authenticator.completeBootstrap")(function* (proof) {
        const { org, resource } = proof.targets;
        yield* verifyBootstrap(input.token);
        const now = yield* Clock.currentTimeMillis;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE bootstrap_token SET used_at = ${now} WHERE singleton = 1`;
        const summary = yield* Users.insert({
          id: resource,
          username: input.username,
          passwordHash,
          now,
        });
        yield* Memberships.put({
          person: resource,
          role: Access.NODE_ADMIN_ROLE_ID,
          scope: Access.NODE_SCOPE,
          now,
        });
        yield* Organisations.insert({
          id: org,
          name: input.organisationName,
          budget: input.budget,
          now,
        });
        yield* Memberships.put({
          person: resource,
          role: Access.OWNER_ROLE_ID,
          scope: Access.orgScope(org),
          now,
        });
        return { result: { person: summary, organisationId: org } };
      }),
    );
  });

  const resetAdminPassword: Shape["resetAdminPassword"] = Effect.fn(
    "Authenticator.resetAdminPassword",
  )(function* (input) {
    const passwordHash = yield* credentials.hashPassword(input.newPassword);
    yield* authorizer.runSystem(
      "node-local reset",
      "person.resetPassword",
      {},
      Effect.fn("Authenticator.resetPassword")(function* () {
        const now = yield* Clock.currentTimeMillis;
        const sql = yield* SqlClient.SqlClient;
        const admin = yield* sql`
          UPDATE person
          SET password_hash = ${passwordHash}, disabled_at = NULL, revision = revision + 1,
            updated_at = ${now}
          WHERE username = ${input.username} AND deactivated_at IS NULL
          RETURNING id
        `.pipe(
          Rows.oneOr(Schema.Struct({ id: Ids.PersonId }), () =>
            NotFound.make({ resource: input.username }),
          ),
        );
        yield* Memberships.put({
          person: admin.id,
          role: Access.NODE_ADMIN_ROLE_ID,
          scope: Access.NODE_SCOPE,
          now,
        });
        yield* sql`
          UPDATE session SET revoked_at = ${now}, user_agent = NULL, ip = NULL
          WHERE person_id = ${admin.id} AND revoked_at IS NULL
        `;
        const rights = [
          yield* rightsChanged({
            scope: `person:${admin.id}`,
            resourceId: admin.id,
          }),
        ];
        return { result: undefined, events: rights };
      }),
    );
  });

  return Authenticator.of({
    authenticateCookie,
    authenticateBearer,
    login,
    logout,
    listSessions,
    revokeSession,
    createBootstrapToken,
    bootstrap,
    resetAdminPassword,
  });
});

export const layer = Layer.effect(Authenticator, make);
