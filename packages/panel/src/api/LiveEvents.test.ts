import { Ids, SessionEndpoints } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { bodyOf, testMe } from "../access/TestAccount.ts";
import { Notices } from "../ui/notices.ts";
import { LiveEvents } from "./LiveEvents.ts";
import { SessionLive } from "./SessionLive.ts";
import { refusal, TestNode } from "./TestNode.ts";
import { TestNavigation } from "./TestPanel.ts";

const RESET = `data: {"type":"reset","data":{"reason":"boot_epoch_mismatch","buildId":"build"}}\n\n`;

const seconds = (count: number) =>
  Effect.repeat(TestClock.adjust("100 millis"), { times: count * 10 - 1 });

const following = Effect.gen(function* () {
  const node = yield* TestNode;
  yield* node.answer("GET /api/me", bodyOf(SessionEndpoints.MeSnapshot, testMe()));
  const { follow } = yield* LiveEvents;
  const states = yield* Ref.make<ReadonlyArray<string>>([]);
  yield* follow.pipe(
    Stream.runForEach(({ state }) => Ref.update(states, (before) => [...before, state])),
    Effect.forkScoped,
  );
  const opened = yield* Ref.make<ReadonlyArray<number>>([]);
  const serve = (reply: { readonly status: number; readonly body: string }) =>
    node.answer("GET /api/events", () =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* Ref.update(opened, (before) => [...before, now]);
        return reply;
      }),
    );
  return { node, states, opened, serve };
});

layer(
  SessionLive.pipe(
    Layer.provideMerge(Layer.mergeAll(TestNode.layer, Notices.layer, TestNavigation)),
  ),
  {
    buildPerTest: true,
  },
)("LiveEvents", (it) => {
  it.effect("opens the stream again at once when a node back from an outage resets it", () =>
    Effect.gen(function* () {
      const { states, opened, serve } = yield* following;
      yield* serve(refusal(503, "Down"));
      yield* seconds(20);
      const attempts = (yield* Ref.get(opened)).length;
      assert.isAtLeast(attempts, 4);
      yield* serve({ status: 200, body: RESET });
      yield* seconds(16);
      const [reset = 0, next = Infinity] = (yield* Ref.get(opened)).slice(attempts);
      assert.isAtMost(next - reset, 1000);
      const told = yield* Ref.get(states);
      assert.include(told, "live");
    }),
  );

  it.effect("says that the node answers when only its stream does not open", () =>
    Effect.gen(function* () {
      const { node, serve } = yield* following;
      const { follow } = yield* LiveEvents;
      const answers = yield* Ref.make(false);
      yield* follow.pipe(
        Stream.runForEach((live) => Ref.set(answers, live.answers === true)),
        Effect.forkScoped,
      );
      yield* serve(refusal(502, "Down"));
      yield* node.answer("GET /api/live", Effect.succeed(refusal(502, "Down")));
      yield* seconds(20);
      const down = yield* Ref.get(answers);
      assert.isFalse(down);
      yield* node.answer("GET /api/live", Effect.succeed({ status: 200, body: "{}" }));
      yield* seconds(70);
      const up = yield* Ref.get(answers);
      assert.isTrue(up);
    }),
  );

  it.effect("slows down for a node that only ever resets", () =>
    Effect.gen(function* () {
      const { opened, serve } = yield* following;
      yield* serve({ status: 200, body: RESET });
      yield* seconds(120);
      const attempts = yield* Ref.get(opened);
      assert.isAtLeast(attempts.length, 6);
      assert.isAtMost(attempts.length, 12);
    }),
  );

  it.effect("goes on when a view ended again before the panel learned of it", () =>
    Effect.gen(function* () {
      const { node, opened, serve } = yield* following;
      const me = testMe();
      const viewed = { ...me, person: { ...me.person, id: Ids.PersonId.make("per_4rjwbb") } };
      const answers = [me, viewed].map((each) => bodyOf(SessionEndpoints.MeSnapshot, each));
      const last = bodyOf(SessionEndpoints.MeSnapshot, me);
      yield* node.answer("GET /api/me", () => answers.shift() ?? last);
      yield* serve({ status: 200, body: RESET });
      yield* seconds(20);
      const attempts = yield* Ref.get(opened);
      assert.isAbove(attempts.length, 1);
    }),
  );
});
