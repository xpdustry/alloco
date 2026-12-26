import { Access } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ADMIN } from "#access/TestAccess.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  as,
  bodyAs,
  Created,
  jsonText,
  PASSWORD,
  type Send,
  sessionOf,
  signIn,
  withApi,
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
    ReadSql.use((sql) =>
      sql`SELECT id, user_agent, ip FROM session`.pipe(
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
  send.get("/v1/me", cookie).pipe(
    bodyAs(Access.Me),
    Effect.flatMap((me) =>
      me.sessionId === null
        ? Effect.die("signed in without a session")
        : Effect.succeed(me.sessionId),
    ),
  );

layer(TestStore.platform, { buildPerTest: true })("session routes", (it) => {
  describe("GET /v1/me/sessions", () => {
    it.effect(
      "lists the caller's live sessions, marks this one, and never a secret",
      withApi(function* ({ send }, { org }) {
        const laptop = yield* signIn(send);
        const phone = yield* signIn(send);
        const listed = yield* send.get("/v1/me/sessions", laptop);
        const { sessions } = yield* decodeSessions(listed.json);
        // The world's own sign-in, then these two.
        assert.lengthOf(sessions, 3);
        const me = yield* send.get("/v1/me", laptop).pipe(bodyAs(Access.Me));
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
        yield* answers(send.delete(`/v1/me/sessions/${other.value.id}`, laptop), 204);
        const after = yield* send.get("/v1/me/sessions", laptop).pipe(bodyAs(Access.SessionList));
        assert.lengthOf(after.sessions, 2);
        assert.isFalse(Arr.some(after.sessions, (session) => session.id === other.value.id));

        const minted = yield* send
          .post("/v1/me/tokens", laptop, {
            expiresAt: null,
            name: "agent",
            grants: [{ scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID }],
          })
          .pipe(bodyAs(Created));
        yield* answersProblem(send("/v1/me/sessions", { bearer: minted.secret }), 403);
      }),
    );

    it.effect(
      "shows where each session signed in from, bounded and without control characters",
      withApi(function* ({ send }) {
        const firefox = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";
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
        const { sessions } = yield* send
          .get("/v1/me/sessions", browser)
          .pipe(bodyAs(Access.SessionList));
        const current = Arr.findFirst(sessions, (session) => session.current);
        if (current._tag === "None") return assert.fail("this session is missing");
        assert.strictEqual(current.value.userAgent, firefox);
        assert.strictEqual(current.value.ip, "198.51.100.23");
        // Signed in within the same millisecond here, so in no set order.
        const others = Arr.filter(sessions, (session) => !session.current);
        assert.isTrue(others.some((session) => session.userAgent === null && session.ip === null));
        assert.include(
          Arr.map(others, (session) => session.userAgent),
          "x".repeat(512),
        );
      }),
    );
  });

  describe("POST /v1/auth/login", () => {
    it.effect(
      "keeps a session for 30 days unless asked not to remember it",
      withApi(function* ({ send }) {
        const signInWith = Effect.fn(function* (remember?: boolean) {
          const before = yield* Clock.currentTimeMillis;
          const sent = yield* send("/v1/auth/login", {
            method: "POST",
            json: {
              username: ADMIN.username,
              password: PASSWORD,
              ...(remember === undefined ? {} : { remember }),
            },
          });
          const { expiresAt } = yield* as(Access.SignedIn)(sent.json);
          const cookie = sessionOf(sent);
          const { sessions } = yield* send
            .get("/v1/me/sessions", cookie.value)
            .pipe(bodyAs(Access.SessionList));
          return {
            hours: Math.round((expiresAt.epochMilliseconds - before) / 3_600_000),
            listed: sessions.find(({ current }) => current)?.expiresAt.epochMilliseconds,
            answered: expiresAt.epochMilliseconds,
            lasting: cookie.options?.expires !== undefined,
          };
        });
        const [omitted, kept, brief] = [
          yield* signInWith(),
          yield* signInWith(true),
          yield* signInWith(false),
        ];
        assert.deepStrictEqual([omitted.hours, omitted.lasting], [720, true]);
        assert.deepStrictEqual([kept.hours, kept.lasting], [720, true]);
        assert.deepStrictEqual([brief.hours, brief.lasting], [12, false]);
        assert.strictEqual(brief.listed, brief.answered);
      }),
    );
  });

  describe("ended sessions", () => {
    it.effect(
      "forget where they signed in from on revocation and logout",
      withApi(function* ({ send }) {
        const laptop = yield* signInFrom(send, "Laptop");
        const phone = yield* signInFrom(send, "Phone");
        const laptopId = yield* sessionIdOf(send, laptop);
        const phoneId = yield* sessionIdOf(send, phone);
        const live = yield* metadataOf(phoneId);
        assert.deepStrictEqual(live, { id: phoneId, user_agent: "Phone", ip: "198.51.100.23" });

        yield* answers(send.delete(`/v1/me/sessions/${phoneId}`, laptop), 204);
        const revoked = yield* metadataOf(phoneId);
        assert.deepStrictEqual(revoked, { id: phoneId, user_agent: null, ip: null });

        yield* answers(send.post("/v1/auth/logout", laptop), 204);
        const loggedOut = yield* metadataOf(laptopId);
        assert.deepStrictEqual(loggedOut, { id: laptopId, user_agent: null, ip: null });
      }),
    );
  });
});
