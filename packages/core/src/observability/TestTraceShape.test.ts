import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";

import * as TestTraceShape from "./TestTraceShape.ts";

const watching = () => {
  const findings: Array<TestTraceShape.Finding> = [];
  const tracer = TestTraceShape.watch(
    Tracer.make({ span: (options) => new Tracer.NativeSpan(options) }),
    (finding) => findings.push(finding),
  );
  return { findings, run: Effect.withTracer(tracer) };
};

/** Runs `each` `times` times, then completes `done`. */
const counting = Effect.fn("TestTraceShapeTest.counting")(function* (
  times: number,
  each: Effect.Effect<void>,
) {
  const done = yield* Deferred.make<void>();
  const seen = yield* Ref.make(0);
  const step = Effect.andThen(
    each,
    Effect.flatMap(
      Ref.updateAndGet(seen, (n) => n + 1),
      (n) => (n === times ? Deferred.succeed(done, undefined) : Effect.void),
    ),
  );
  return { done, step };
});

/** Consumes a queue until interrupted, the way an engine event consumer does. */
const consumer = Effect.fn("TestTraceShapeTest.consumer")(function* (handle: Effect.Effect<void>) {
  const { done, step } = yield* counting(TestTraceShape.REPEAT_LIMIT, handle);
  const queue = yield* Queue.unbounded<number>();
  const fiber = yield* Stream.fromQueue(queue).pipe(
    Stream.runForEach(() => step),
    Effect.withSpan("consume"),
    Effect.forkChild,
  );
  yield* Queue.offerAll(queue, Arr.range(1, TestTraceShape.REPEAT_LIMIT));
  yield* Deferred.await(done);
  yield* Fiber.interrupt(fiber);
});

/** A layer that forks a loop inside its span, the way a `make` wrapped in `Effect.fn` does. */
const looping = Effect.fn("TestTraceShapeTest.looping")(function* (tick: Effect.Effect<void>) {
  const { done, step } = yield* counting(TestTraceShape.LATE_LIMIT, tick);
  const ticks = yield* Queue.unbounded<void>();
  const background = Layer.effectDiscard(
    Effect.forever(Effect.andThen(Queue.take(ticks), step)).pipe(
      Effect.forkScoped,
      Effect.withSpan("make"),
    ),
  );
  yield* Queue.offerAll(
    ticks,
    Arr.map(Arr.range(1, TestTraceShape.LATE_LIMIT), () => undefined),
  ).pipe(Effect.andThen(Deferred.await(done)), Effect.provide(background));
});

describe("TestTraceShape", () => {
  it.effect("flags a consumer that traces each item under its own span", () =>
    Effect.gen(function* () {
      const watched = watching();
      yield* consumer(Effect.void.pipe(Effect.withSpan("handle"))).pipe(watched.run);
      assert.deepStrictEqual(watched.findings, [
        { kind: "endless", parent: "consume", child: "handle" },
      ]);
    }),
  );

  it.effect("accepts the same consumer once each item starts its own trace", () =>
    Effect.gen(function* () {
      const watched = watching();
      yield* consumer(Effect.void.pipe(Effect.withSpan("handle", { root: true }))).pipe(
        watched.run,
      );
      assert.deepStrictEqual(watched.findings, []);
    }),
  );

  it.effect("flags a loop that a layer forks inside its span and that outlives it", () =>
    Effect.gen(function* () {
      const watched = watching();
      yield* looping(Effect.void.pipe(Effect.withSpan("tick"))).pipe(watched.run);
      assert.deepStrictEqual(watched.findings, [
        { kind: "outlived", parent: "make", child: "tick" },
      ]);
    }),
  );

  it.effect("accepts the same loop once each tick starts its own trace", () =>
    Effect.gen(function* () {
      const watched = watching();
      yield* looping(Effect.void.pipe(Effect.withSpan("tick", { root: true }))).pipe(watched.run);
      assert.deepStrictEqual(watched.findings, []);
    }),
  );

  it.effect("accepts a loop that finishes, however long, and a one-off fork", () =>
    Effect.gen(function* () {
      const watched = watching();
      yield* Effect.forEach(Arr.range(1, 50), () => Effect.void.pipe(Effect.withSpan("step")), {
        concurrency: 1,
        discard: true,
      }).pipe(Effect.withSpan("batch"), watched.run);
      const latch = yield* Deferred.make<void>();
      const noted = yield* Deferred.make<void>();
      yield* Deferred.await(latch).pipe(
        Effect.andThen(Effect.void.pipe(Effect.withSpan("note"))),
        Effect.andThen(Deferred.succeed(noted, undefined)),
        Effect.forkDetach,
        Effect.withSpan("request"),
        watched.run,
      );
      yield* Deferred.succeed(latch, undefined);
      yield* Deferred.await(noted);
      assert.deepStrictEqual(watched.findings, []);
    }),
  );
});
