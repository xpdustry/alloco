import { Access } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { ADMIN } from "#access/TestAccess.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  as,
  Created,
  harness,
  jsonText,
  PASSWORD,
  type Send,
  sessionOf,
  signIn,
} from "./TestHttp.ts";

const decodeSessions = as(Access.SessionList);

const Metadata = Schema.Struct({
  id: Schema.String,
  user_agent: Schema.NullOr(Schema.String),
  ip: Schema.NullOr(Schema.String),
});

/** Where each stored session signed in from, straight from SQLite. */
const metadata = Effect.flatMap(ReadDb, (readDb) =>
  readDb.read(
    SqlClient.SqlClient.use((sql) =>
      sql`SELECT id, user_agent, ip FROM sessions`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Metadata))),
      ),
    ),
  ),
);

const metadataOf = (id: string) =>
  Effect.map(metadata, (rows) => rows.find((row) => row.id === id));

const signInFrom = (send: Send, userAgent: string) =>
  send("/v1/auth/login", {
    method: "POST",
    remoteAddress: "198.51.100.23",
    headers: { "user-agent": userAgent },
    json: { username: ADMIN.username, password: PASSWORD },
  }).pipe(Effect.map((sent) => sessionOf(sent).value));

/** The id of the session `cookie` signs in as. */
const sessionIdOf = (send: Send, cookie: string) =>
  send("/v1/me", { cookie }).pipe(
    Effect.flatMap((sent) => as(Access.Me)(sent.json)),
    Effect.flatMap((me) =>
      me.sessionId === null
        ? Effect.die("signed in without a session")
        : Effect.succeed(me.sessionId),
    ),
  );

layer(TestStore.platform, { buildPerTest: true })("session routes", (it) => {
  describe("GET /v1/me/sessions", () => {
    it.effect("lists the caller's live sessions, marks this one, and never a secret", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const laptop = yield* signIn(send);
          const phone = yield* signIn(send);
          const listed = yield* send("/v1/me/sessions", { cookie: laptop });
          const { sessions } = yield* decodeSessions(listed.json);
          // The world's own sign-in, then these two.
          assert.lengthOf(sessions, 3);
          const me = yield* send("/v1/me", { cookie: laptop }).pipe(
            Effect.flatMap((sent) => as(Access.Me)(sent.json)),
          );
          const current = Arr.filter(sessions, (session) => session.current);
          assert.deepStrictEqual(
            Arr.map(current, (session) => session.id),
            [me.sessionId],
          );
          const body = yield* jsonText(listed.json);
          assert.notInclude(body, laptop);
          assert.notInclude(body, phone);
          assert.notInclude(body, "secret");

          const other = Arr.findFirst(sessions, (session) => !session.current);
          if (other._tag === "None") return assert.fail("the second session is missing");
          yield* answers(
            send(`/v1/me/sessions/${other.value.id}`, { method: "DELETE", cookie: laptop }),
            204,
          );
          const after = yield* send("/v1/me/sessions", { cookie: laptop }).pipe(
            Effect.flatMap((sent) => decodeSessions(sent.json)),
          );
          assert.lengthOf(after.sessions, 2);
          assert.isFalse(Arr.some(after.sessions, (session) => session.id === other.value.id));

          const minted = yield* send("/v1/me/tokens", {
            method: "POST",
            cookie: laptop,
            json: {
              name: "agent",
              grants: [{ scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID }],
            },
          }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
          yield* answersProblem(send("/v1/me/sessions", { bearer: minted.secret }), 403);
        }),
      ),
    );

    it.effect(
      "shows where each session signed in from, bounded and without control characters",
      () =>
        TestLifecycle.world(() =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const firefox =
              "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";
            const browser = yield* send("/v1/auth/login", {
              method: "POST",
              remoteAddress: "198.51.100.23",
              headers: { "user-agent": `  ${firefox}\u0007 ` },
              json: { username: ADMIN.username, password: PASSWORD },
            }).pipe(Effect.map((sent) => sessionOf(sent).value));
            yield* send("/v1/auth/login", {
              method: "POST",
              headers: { "user-agent": "x".repeat(2000) },
              json: { username: ADMIN.username, password: PASSWORD },
            });
            yield* send("/v1/auth/login", {
              method: "POST",
              headers: { "user-agent": "   " },
              json: { username: ADMIN.username, password: PASSWORD },
            });
            const { sessions } = yield* send("/v1/me/sessions", { cookie: browser }).pipe(
              Effect.flatMap((sent) => decodeSessions(sent.json)),
            );
            const current = Arr.findFirst(sessions, (session) => session.current);
            if (current._tag === "None") return assert.fail("this session is missing");
            assert.strictEqual(current.value.userAgent, firefox);
            assert.strictEqual(current.value.ip, "198.51.100.23");
            const [blank, long] = sessions;
            assert.isNull(blank?.userAgent);
            assert.isNull(blank?.ip);
            assert.strictEqual(long?.userAgent, "x".repeat(512));
          }),
        ),
    );
  });

  describe("ended sessions", () => {
    it.effect("forget where they signed in from on revocation and logout", () =>
      TestLifecycle.world(() =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const laptop = yield* signInFrom(send, "Laptop");
          const phone = yield* signInFrom(send, "Phone");
          const laptopId = yield* sessionIdOf(send, laptop);
          const phoneId = yield* sessionIdOf(send, phone);
          const live = yield* metadataOf(phoneId);
          assert.deepStrictEqual(live, { id: phoneId, user_agent: "Phone", ip: "198.51.100.23" });

          yield* answers(
            send(`/v1/me/sessions/${phoneId}`, { method: "DELETE", cookie: laptop }),
            204,
          );
          const revoked = yield* metadataOf(phoneId);
          assert.deepStrictEqual(revoked, { id: phoneId, user_agent: null, ip: null });

          yield* answers(send("/v1/auth/logout", { method: "POST", cookie: laptop }), 204);
          const loggedOut = yield* metadataOf(laptopId);
          assert.deepStrictEqual(loggedOut, { id: laptopId, user_agent: null, ip: null });
        }),
      ),
    );
  });
});
