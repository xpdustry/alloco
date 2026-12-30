import { Catalog } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import { TestClock } from "effect/testing";

import { ADMIN } from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  bodyAs,
  jsonText,
  PASSWORD,
  type Sent,
  sessionOf,
  signIn,
  withAdmin,
  withSeed,
} from "./TestHttp.ts";

/** Whether a login's session cookie came back `Secure`. */
const secureOf = (sent: Sent) => sessionOf(sent).options?.secure === true;

layer(TestStore.platform, { buildPerTest: true })("gateway routes", (it) => {
  describe("node gateway", () => {
    it.effect(
      "admits the panel's hostname and origin from the moment it is set, until cleared",
      withAdmin(function* ({ send, cookie }, { org }) {
        const panel = { host: "panel.example.com", origin: "https://panel.example.com" };
        const setPanel = (hostname: string | null) =>
          send.put("/api/node/gateway/panel-hostname", cookie, { hostname });
        yield* answersProblem(send("/api/me", { cookie, host: panel.host }), 421);

        const loopback = yield* send("/api/auth/login", {
          method: "POST",
          json: { username: ADMIN.username, password: PASSWORD },
        });
        assert.isFalse(secureOf(loopback), "plain-http loopback cannot carry a Secure cookie");
        yield* answers(setPanel(panel.host), 200);
        const behindPanel = yield* send("/api/auth/login", {
          method: "POST",
          json: { username: ADMIN.username, password: PASSWORD },
          host: panel.host,
        });
        assert.isTrue(secureOf(behindPanel), "the panel is served over https from now on");
        yield* answers(send("/api/me", { cookie, host: panel.host }), 200);
        yield* answers(
          send(`/api/orgs/${org}/projects`, {
            method: "POST",
            cookie,
            json: { name: "from-panel" },
            ...panel,
          }),
          201,
        );
        yield* answersProblem(
          send(`/api/orgs/${org}/projects`, {
            method: "POST",
            cookie,
            json: { name: "from-elsewhere" },
            host: panel.host,
            origin: "https://evil.test",
          }),
          403,
        );

        yield* answers(setPanel(null), 200);
        yield* answersProblem(send("/api/me", { cookie, host: panel.host }), 421);
        yield* answersProblem(
          send(`/api/orgs/${org}/projects`, {
            method: "POST",
            cookie,
            json: { name: "stale" },
            origin: panel.origin,
          }),
          403,
        );
      }),
    );

    it.effect(
      "keeps an address the panel left from being claimed while a session from there may live",
      withSeed(function* ({ send, cookie, first }) {
        const setPanel = (hostname: string | null) =>
          answers(send.put("/api/node/gateway/panel-hostname", cookie, { hostname }), 200);
        const port = yield* send
          .post(`/api/units/${first.id}/ports`, cookie, {
            containerPort: 8080,
            protocol: "tcp",
            http: true,
          })
          .pipe(bodyAs(Catalog.UnitPort));
        const claim = (hostname: string) =>
          send.post(`/api/units/${first.id}/domains`, cookie, { portId: port.id, hostname });

        yield* setPanel("one.example.com");
        yield* setPanel("two.example.com");
        // Saved again as it is, the panel leaves nothing.
        yield* setPanel("two.example.com");
        yield* setPanel(null);
        for (const left of ["one.example.com", "two.example.com"]) {
          const refused = yield* claim(left);
          assert.strictEqual(refused.status, 422, left);
          assert.include(yield* jsonText(refused.json), `The alloco panel was at ${left}`);
        }
        // The panel itself may go back, and leaves later than it first did.
        yield* TestClock.adjust("20 days");
        yield* setPanel("one.example.com");
        yield* setPanel("three.example.com");
        yield* TestClock.adjust("11 days");
        const again = yield* signIn(send, ADMIN.username);
        const claimLater = (hostname: string) =>
          send.post(`/api/units/${first.id}/domains`, again, { portId: port.id, hostname });
        assert.strictEqual((yield* claimLater("one.example.com")).status, 422);
        assert.strictEqual((yield* claimLater("two.example.com")).status, 201);
      }),
    );
  });
});
