import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";

import { promptly } from "./promptScheduler.ts";

class Small extends Context.Service<Small, string>()("test/Small") {}

const tasks = new Scheduler.MixedScheduler();

/** A browser whose task has no time left, so it stops every fiber that asks. */
const busy: Scheduler.Scheduler = {
  executionMode: "async",
  shouldYield: (fiber) => fiber.currentOpCount > 1,
  makeDispatcher: () => tasks.makeDispatcher(),
};

const endsAtOnce = Effect.fnUntraced(function* <A>(
  scheduler: Scheduler.Scheduler,
  effect: Effect.Effect<A>,
) {
  const fiber = yield* effect.pipe(
    Effect.provideService(Scheduler.Scheduler, scheduler),
    Effect.forkScoped({ startImmediately: true }),
  );
  return fiber.pollUnsafe() !== undefined;
});

describe("promptly", () => {
  const build = Effect.scoped(Layer.build(Layer.sync(Small, () => "built")));

  it.effect("builds a small layer at once in a busy browser", () =>
    Effect.gen(function* () {
      const before = yield* endsAtOnce(busy, build);
      const after = yield* endsAtOnce(promptly(busy), build);
      assert.deepStrictEqual([before, after], [false, true]);
    }),
  );

  it.effect("still gives the browser its turn during long work", () =>
    Effect.gen(function* () {
      const long = Effect.forEach(Array.from({ length: 1_000 }), () => Effect.void, {
        concurrency: 1,
      });
      const ended = yield* endsAtOnce(promptly(busy), long);
      assert.isFalse(ended);
    }),
  );
});
