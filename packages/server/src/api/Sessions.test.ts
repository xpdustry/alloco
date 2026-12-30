import { Access } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { ADMIN } from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  as,
  bodyAs,
  jsonText,
  PASSWORD,
  sessionOf,
  signIn,
  withApi,
  mint,
} from "./TestHttp.ts";

const decodeSessions = as(Access.SessionList);

layer(TestStore.platform, { buildPerTest: true })("session routes", (it) => {
  describe("GET /api/me/sessions", () => {
    it.effect(
      "lists the caller's live sessions, marks this one, and never a secret",
      withApi(function* ({ send }, { org }) {
        const laptop = yield* signIn(send);
        const phone = yield* signIn(send);
        const listed = yield* send.get("/api/me/sessions", laptop);
        const { sessions } = yield* decodeSessions(listed.json);
        // The world's own sign-in, then these two.
        assert.lengthOf(sessions, 3);
        const me = yield* send.get("/api/me", laptop).pipe(bodyAs(Access.Me));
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
        yield* answers(send.delete(`/api/me/sessions/${other.value.id}`, laptop), 204);
        const after = yield* send.get("/api/me/sessions", laptop).pipe(bodyAs(Access.SessionList));
        assert.lengthOf(after.sessions, 2);
        assert.isFalse(Arr.some(after.sessions, (session) => session.id === other.value.id));

        const minted = yield* mint(send, laptop, [
          { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
        ]);
        yield* answersProblem(send("/api/me/sessions", { bearer: minted.secret }), 403);
      }),
    );
  });

  describe("POST /api/auth/login", () => {
    it.effect(
      "keeps a session for 30 days unless asked not to remember it",
      withApi(function* ({ send }) {
        const signInWith = Effect.fn(function* (remember?: boolean) {
          const before = yield* Clock.currentTimeMillis;
          const sent = yield* send("/api/auth/login", {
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
            .get("/api/me/sessions", cookie.value)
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
});
