import { Ids, SessionEndpoints } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { bodyOf, testMe, testOrg } from "./account/shared/TestAccount.ts";
import { refusal, TestNode } from "./api/TestNode.ts";
import { PanelTest, pass } from "./api/TestPanel.ts";
import { App } from "./App.ts";

const ME = "GET /v1/me";
const ORGS = "GET /v1/orgs";
const EVENTS = "GET /v1/events";

const signedOut = Effect.succeed(refusal(401, "Sign in to continue"));

const meAs = (id: string, username: string) =>
  bodyOf(SessionEndpoints.MeSnapshot, {
    ...testMe(),
    person: { id: Ids.PersonId.make(id), username },
    organisations: username === "grace" ? [testOrg] : [],
  });

const ada = meAs("per_3rjwbb", "ada");

const place = {
  path: "/",
  search: "",
  entry: "first",
  idx: 0,
  kind: "push",
  animated: false,
  deserted: false,
} as const;

const open = Effect.gen(function* () {
  const node = yield* TestNode;
  yield* node.answer(ME, ada);
  return { node, play: yield* HtmlPlay.make(App, { shell: "desktop", place, mac: false }) };
});

const seconds = (count: number) => pass(count * 20, "50 millis");

const count = (request: string) =>
  Effect.map(
    Effect.flatMap(TestNode, ({ asked }) => asked),
    (asked) => asked.filter((each) => each === request).length,
  );

const heading = (name: string) => HtmlLocator.role("heading", { name });

const account = (username: string) =>
  HtmlLocator.role("button", { name: `Account menu, ${username}` });

layer(PanelTest, { buildPerTest: true })("App", (it) => {
  it.effect("follows one stream without any organisation, and says when it is cut off", () =>
    Effect.gen(function* () {
      const { play } = yield* open;
      yield* seconds(1);
      yield* play.expect(Locator.text("You are not in an organisation yet")).toHaveCount(1);
      const opened = yield* count(EVENTS);
      assert.strictEqual(opened, 1);
      yield* play.expect(Locator.text("Reconnecting")).toBeAbsent();
    }),
  );

  it.effect("waits longer each time the stream cannot be opened", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* node.answer(EVENTS, Effect.succeed(refusal(503, "The node is starting")));
      const { play } = yield* open;
      yield* seconds(20);
      yield* play
        .expect(Locator.inside(HtmlLocator.role("status"), Locator.text("Reconnecting")))
        .toHaveCount(1);
      const opened = yield* count(EVENTS);
      assert.strictEqual(opened, 5);
    }),
  );

  it.effect("says it is offline when the network goes before the stream opens", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* node.answer(EVENTS, Effect.never);
      const { play } = yield* open;
      yield* seconds(1);
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const before = Object.getOwnPropertyDescriptor(globalThis.navigator, "onLine");
          Object.defineProperty(globalThis.navigator, "onLine", {
            value: false,
            configurable: true,
          });
          return before;
        }),
        (before) =>
          Effect.sync(() => {
            Reflect.deleteProperty(globalThis.navigator, "onLine");
            if (before !== undefined) Object.defineProperty(globalThis.navigator, "onLine", before);
          }),
      );
      globalThis.dispatchEvent(new Event("offline"));
      yield* seconds(1);
      yield* play
        .expect(Locator.inside(HtmlLocator.role("status"), Locator.text("Offline")))
        .toHaveCount(1);
    }),
  );

  it.effect("asks who is signed in when the stream answers 401, and goes to sign-in", () =>
    Effect.gen(function* () {
      const { node, play } = yield* open;
      yield* seconds(1);
      yield* node.answer(ME, signedOut);
      yield* node.answer(EVENTS, signedOut);
      yield* node.cutEvents;
      yield* seconds(2);
      yield* play.expect(heading("Sign in")).toHaveCount(1);
      const opened = yield* count(EVENTS);
      yield* seconds(20);
      const since = yield* count(EVENTS);
      assert.strictEqual(since, opened);
    }),
  );

  it.effect("does not hammer a stream that refuses a person who is still signed in", () =>
    Effect.gen(function* () {
      const { node, play } = yield* open;
      yield* seconds(1);
      yield* node.answer(EVENTS, Effect.succeed(refusal(403, "You may not follow this")));
      yield* node.cutEvents;
      yield* seconds(20);
      yield* play.expect(heading("Fleet")).toHaveCount(1);
      const asked = yield* Effect.all([count(EVENTS), count(ME), count(ORGS)], { concurrency: 1 });
      assert.deepStrictEqual(asked, [2, 3, 0], "what the person may see is read again once");
    }),
  );

  it.effect("shows who is signed in now when the stream opens again for someone else", () =>
    Effect.gen(function* () {
      const { node, play } = yield* open;
      yield* seconds(1);
      yield* play.expect(account("ada")).toHaveCount(1);
      yield* node.answer(ME, meAs("per_9kzmcc", "grace"));
      yield* node.cutEvents;
      yield* seconds(3);
      yield* play.expect(account("grace")).toHaveCount(1);
      yield* play.expect(account("ada")).toBeAbsent();
      yield* play.expect(Locator.text("You are not in an organisation yet")).toBeAbsent();
    }),
  );

  it.effect("stays disconnected until it knows who the stream is for", () =>
    Effect.gen(function* () {
      const { node, play } = yield* open;
      yield* seconds(1);
      yield* node.answer(ME, Effect.succeed(refusal(503, "The node is starting")));
      yield* node.cutEvents;
      yield* seconds(3);
      yield* play
        .expect(Locator.inside(HtmlLocator.role("status"), Locator.text("Reconnecting")))
        .toHaveCount(1);
      const opened = yield* count(EVENTS);
      assert.strictEqual(opened, 1);
      yield* node.answer(ME, meAs("per_9kzmcc", "grace"));
      yield* seconds(8);
      yield* play.expect(account("grace")).toHaveCount(1);
      yield* play.expect(Locator.text("Reconnecting")).toBeAbsent();
    }),
  );

  it.effect("says why it cannot tell who it shows after a view, and asks again by itself", () =>
    Effect.gen(function* () {
      const { node, play } = yield* open;
      const viewing = `{"by":{"id":"per_3rjwbb","username":"ada"},"until":"1970-01-01T01:00:00Z"}`;
      const grace = yield* meAs("per_9kzmcc", "grace");
      const asGrace = {
        ...grace,
        body: grace.body.replace(`"viewing":null`, `"viewing":${viewing}`),
      };
      yield* node.answer(ME, Effect.succeed(asGrace));
      yield* node.answer("DELETE /v1/me/view", () =>
        Effect.as(node.answer(ME, Effect.succeed(refusal(503, "The node is starting"))), {
          status: 204,
          body: "",
        }),
      );
      yield* seconds(1);
      yield* node.cutEvents;
      yield* seconds(3);
      yield* play.click(HtmlLocator.role("button", { name: "Exit" }));
      yield* seconds(3);
      yield* play.expect(Locator.text(/temporarily unreachable/u)).toHaveCount(1);
      yield* node.answer(ME, ada);
      yield* seconds(3);
      yield* play.expect(account("ada")).toHaveCount(1);
    }),
  );

  it.effect("keeps nothing of the person before when the session becomes someone else's", () =>
    Effect.gen(function* () {
      const { node, play } = yield* open;
      yield* seconds(1);
      yield* play.expect(account("ada")).toHaveCount(1);
      yield* node.answer(ME, meAs("per_9kzmcc", "grace"));
      yield* node.answer(EVENTS, signedOut);
      yield* node.cutEvents;
      yield* seconds(2);
      yield* play.expect(account("grace")).toHaveCount(1);
      yield* play.expect(account("ada")).toBeAbsent();
      yield* play.expect(Locator.text("You are not in an organisation yet")).toBeAbsent();
    }),
  );
});
