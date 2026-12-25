/** Pairing over `/v1`: who may decide, what the minted token may do, and what never leaves. */
import { Access, Pairings } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import * as TestStore from "#store/TestStore.ts";
import { DEFAULTS } from "#system/LoginThrottle.ts";

import {
  answers,
  answersProblem,
  as,
  bodyAs,
  Created,
  elsewhere,
  inviteBob,
  jsonText,
  type Send,
  signIn,
  withAdmin,
  withApi,
} from "./TestHttp.ts";

const start = (send: Send) =>
  send("/v1/auth/pairings", { method: "POST", json: { name: "mcp@laptop" } }).pipe(
    bodyAs(Pairings.PairingStarted),
  );

const claim = (send: Send, pollKey: string) =>
  send("/v1/auth/pairings/claim", { method: "POST", json: { pollKey } });

const decide = (
  send: Send,
  how: "preview" | "approve" | "deny",
  json: object,
  caller: { readonly cookie?: string; readonly bearer?: string },
) => send(`/v1/me/pairings/${how}`, { method: "POST", json, ...caller });

const LATER = "2099-01-01T00:00:00.000Z";

const viewer = (scope: Access.Scope) => ({
  expiresAt: null,
  name: "agent",
  grants: [{ scope, roleId: Access.VIEWER_ROLE_ID }],
});

layer(TestStore.platform, { buildPerTest: true })("pairing routes", (it) => {
  it.effect(
    "gives the CLI a real scoped token, and its secret to nobody else",
    withApi(function* ({ logged, send }, { org }) {
      const cookie = yield* signIn(send);
      const { code, pollKey } = yield* start(send);
      const pending = yield* claim(send, pollKey);
      assert.deepStrictEqual(pending.json, { status: "pending" });

      const seen = yield* decide(send, "preview", { code }, { cookie });
      const preview = yield* as(Pairings.PairingPreview)(seen.json);
      assert.strictEqual(preview.name, "mcp@laptop");

      const token = viewer(Access.orgScope(org));
      const approved = yield* decide(send, "approve", { code, token }, { cookie });
      assert.strictEqual(approved.status, 201);
      const collected = yield* claim(send, pollKey);
      const outcome = yield* as(Pairings.PairingOutcome)(collected.json);
      if (outcome.status !== "approved") return assert.fail(outcome.status);
      const { secret } = outcome.created;
      const answered = yield* jsonText(approved.json);
      assert.notInclude(answered, secret);
      yield* answersProblem(claim(send, pollKey), 404);

      yield* answers(send(`/v1/orgs/${org}`, { bearer: secret }), 200);
      yield* answersProblem(
        send(`/v1/orgs/${org}/projects`, { method: "POST", bearer: secret, json: { name: "x" } }),
        403,
      );
      const listed = yield* send.get("/v1/me/tokens", cookie).pipe(bodyAs(Access.TokenList));
      assert.isTrue(Arr.some(listed.tokens, (each) => each.id === outcome.created.token.id));

      const logs = yield* Effect.map(logged, Arr.join("\n"));
      for (const hidden of [secret, pollKey, code]) assert.notInclude(logs, hidden);
    }),
  );

  it.effect(
    "is decided by a signed-in person only, never by a token or no one",
    withAdmin(function* ({ send, cookie }, { org }) {
      const token = viewer(Access.orgScope(org));
      const agent = yield* send.post("/v1/me/tokens", cookie, token).pipe(bodyAs(Created));
      const { code, pollKey } = yield* start(send);
      for (const how of ["preview", "approve", "deny"] as const) {
        const json = how === "approve" ? { code, token } : { code };
        yield* answersProblem(decide(send, how, json, {}), 401);
        yield* answersProblem(decide(send, how, json, { bearer: agent.secret }), 403);
      }
      assert.deepStrictEqual((yield* claim(send, pollKey)).json, { status: "pending" });
      yield* answers(decide(send, "deny", { code }, { cookie }), 204);
      assert.deepStrictEqual((yield* claim(send, pollKey)).json, { status: "denied" });
    }),
  );

  it.effect(
    "grants no more than the person holds, and can be approved again after a refusal",
    withAdmin(function* ({ send, cookie: admin }, { org }) {
      yield* inviteBob(send, admin, Access.orgScope(org));
      const other = yield* elsewhere(send, admin);
      const bob = yield* signIn(send, "bob");
      const { code, pollKey } = yield* start(send);
      const beyond = { ...viewer(Access.orgScope(org)), name: "beyond" };
      const owner = {
        ...beyond,
        grants: [{ scope: Access.orgScope(org), roleId: Access.OWNER_ROLE_ID }],
      };
      yield* answersProblem(decide(send, "approve", { code, token: owner }, { cookie: bob }), 403);
      const hidden = viewer(Access.orgScope(other.org.id));
      yield* answersProblem(decide(send, "approve", { code, token: hidden }, { cookie: bob }), 404);
      // A paired CLI never holds its owner's whole account, whoever approves it.
      const account = { name: "account", grants: [], followsOwner: true, expiresAt: LATER };
      yield* answersProblem(
        decide(send, "approve", { code, token: account }, { cookie: admin }),
        400,
      );
      assert.deepStrictEqual((yield* claim(send, pollKey)).json, { status: "pending" });
      yield* answers(decide(send, "approve", { code, token: beyond }, { cookie: bob }), 201);
    }),
  );

  it.effect(
    "throttles wrong codes without locking sign-in",
    withAdmin(function* ({ send, cookie }) {
      const { code } = yield* start(send);
      for (let at = 0; at < DEFAULTS.pair.attempts; at++) {
        yield* answersProblem(decide(send, "preview", { code: "ZZZZ-ZZZZ" }, { cookie }), 404);
      }
      const throttled = yield* decide(send, "preview", { code }, { cookie });
      assert.strictEqual(throttled.status, 429);
      assert.isDefined(throttled.headers["retry-after"]);
      yield* signIn(send);
    }),
  );
});
