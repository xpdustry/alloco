import { SessionEndpoints } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import { Reactivity } from "effect/reactivity";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { bodyOf, testMe } from "../access/TestAccount.ts";
import { Notices } from "../ui/notices.ts";
import { EVERYTHING } from "./eventTopics.ts";
import { LiveEvents } from "./LiveEvents.ts";
import { GetUnit, ListRecipes, QueriesLive } from "./queries.ts";
import { SessionLive } from "./SessionLive.ts";
import { refusal, TestNode } from "./TestNode.ts";
import { TestNavigation } from "./TestPanel.ts";
import { unitWith } from "./TestUnits.ts";

const unitId = unitWith().id;
const UNIT = `GET /api/units/${unitId}`;
const RECIPES = "GET /api/recipes";

const pass = (millis: number) =>
  Effect.repeat(TestClock.adjust("10 millis"), { times: millis / 10 - 1 });

const recipes = { status: 200, body: `{"cursor":"boot:1","recipes":[]}` };

const following = Effect.gen(function* () {
  const node = yield* TestNode;
  yield* node.answer("GET /api/me", bodyOf(SessionEndpoints.MeSnapshot, testMe()));
  const { follow } = yield* LiveEvents;
  yield* follow.pipe(Stream.runDrain, Effect.forkScoped);
  yield* pass(100);
  const count = (request: string) =>
    Effect.map(node.asked, (asked) => asked.filter((each) => each === request).length);
  const expectReads = Effect.fnUntraced(function* (expected: ReadonlyArray<number>) {
    const asked = yield* Effect.all([count(UNIT), count(RECIPES)], { concurrency: 1 });
    assert.deepStrictEqual(asked, expected);
  });
  return { node, expectReads };
});

const watchUnit = GetUnit.changes({ params: { unitId } }).pipe(Stream.runDrain, Effect.forkScoped);
const watchRecipes = ListRecipes.changes({ query: {} }).pipe(Stream.runDrain, Effect.forkScoped);

layer(
  QueriesLive.pipe(
    Layer.provideMerge(SessionLive),
    Layer.provideMerge(Layer.mergeAll(TestNode.layer, Notices.layer, TestNavigation)),
  ),
  { buildPerTest: true },
)("Live reads", (it) => {
  it.effect("reads again only what an event is about", () =>
    Effect.gen(function* () {
      const { node, expectReads } = yield* following;
      yield* watchUnit;
      yield* watchRecipes;
      yield* pass(500);
      const { invalidate } = yield* Reactivity.Reactivity;
      yield* invalidate(["unit", "unit:unt_4rjwbb"]);
      yield* pass(500);
      yield* expectReads([1, 1]);
      yield* node.rename("renamed");
      yield* pass(1500);
      yield* expectReads([2, 1]);
      yield* node.changedOnNode("recipe");
      yield* pass(1500);
      yield* expectReads([2, 2]);
    }),
  );

  it.effect("sends a failed read again, a few times at once and then every half minute", () =>
    Effect.gen(function* () {
      const { node, expectReads } = yield* following;
      yield* node.answer(RECIPES, Effect.succeed(refusal(503, "Down")));
      yield* watchRecipes;
      yield* pass(3000);
      yield* expectReads([0, 4]);
      yield* pass(20_000);
      yield* expectReads([0, 4]);
      yield* node.answer(RECIPES, Effect.succeed(recipes));
      yield* pass(15_000);
      yield* expectReads([0, 5]);
    }),
  );

  it.effect("leaves a refusal until an event can change it", () =>
    Effect.gen(function* () {
      const { node, expectReads } = yield* following;
      yield* node.answer(RECIPES, Effect.succeed(refusal(403, "Forbidden")));
      yield* watchRecipes;
      yield* pass(35_000);
      yield* expectReads([0, 1]);
      const { invalidate } = yield* Reactivity.Reactivity;
      yield* invalidate([EVERYTHING]);
      yield* pass(300);
      yield* expectReads([0, 2]);
    }),
  );

  it.effect("never sends a change again", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const http = yield* HttpClient.HttpClient;
      const change = "POST /api/projects";
      yield* node.answer(change, Effect.succeed(refusal(503, "Down")));
      yield* Effect.forkScoped(http.post("/api/projects"));
      yield* pass(5000);
      const asked = yield* node.asked;
      assert.deepStrictEqual(asked, [change]);
    }),
  );

  it.effect("reads the screen again after the stream was cut", () =>
    Effect.gen(function* () {
      const { node, expectReads } = yield* following;
      yield* watchUnit;
      yield* watchRecipes;
      yield* pass(300);
      yield* node.cutEvents;
      yield* pass(3000);
      yield* expectReads([2, 2]);
    }),
  );

  it.effect("does not let a read that never ends hold up the others", () =>
    Effect.gen(function* () {
      const { node, expectReads } = yield* following;
      yield* watchUnit;
      yield* pass(300);
      yield* node.answer(RECIPES, Effect.never);
      yield* watchRecipes;
      yield* pass(100);
      yield* node.rename("renamed");
      yield* pass(1000);
      yield* expectReads([1, 1]);
      yield* pass(11_000);
      yield* expectReads([2, 1]);
    }),
  );
});
