import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Metric from "effect/Metric";
import * as References from "effect/References";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as Spans from "#fibers/Spans.ts";

import * as TraceBudget from "./TraceBudget.ts";

const child = (attributes = {}) => Effect.void.pipe(Effect.withSpan("child", { attributes }));

it.effect("splits a trace that grows too long or too large, with links and a report", () => {
  const spans: Array<Tracer.Span> = [];
  const recording = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  const logged: Array<unknown> = [];
  const logger = Logger.make(({ message, fiber }) => {
    logged.push([message, fiber.getRef(References.CurrentLogAnnotations)]);
  });
  const layer = TraceBudget.layer.pipe(
    Layer.provideMerge(Layer.succeed(Tracer.Tracer, recording)),
    Layer.provideMerge(Logger.layer([logger])),
  );

  return Effect.gen(function* () {
    // Spans start at the clock's time, and 30 seconds before it have to exist.
    yield* TestClock.adjust("1 minute");
    const many = Effect.forEach(Arr.range(1, TraceBudget.MAX_SPANS + 1), () => child(), {
      concurrency: 1,
      discard: true,
    });
    yield* many.pipe(Effect.withSpan("many"));
    const large = child({ text: "x".repeat(1_100_000) });
    yield* Effect.andThen(large, large).pipe(Effect.andThen(child()), Effect.withSpan("large"));
    const failing = Effect.die(new Error("x".repeat(1_100_000))).pipe(
      Effect.withSpan("child"),
      Effect.exit,
    );
    yield* Effect.andThen(failing, child()).pipe(Effect.withSpan("failing"));
    const left = yield* Effect.currentSpan.pipe(Effect.withSpan("left"));
    yield* child().pipe(Effect.withParentSpan(left));
    yield* TestClock.adjust("31 seconds");
    yield* child().pipe(Effect.withParentSpan(left));

    const splitFrom = (name: string) => {
      const parent = spans.find((span) => span.name === name);
      const own = spans.filter((span) =>
        span.links.some(
          (link) => link.span === parent && TraceBudget.SPLIT_LINK in link.attributes,
        ),
      );
      for (const span of own) assert.notStrictEqual(span.traceId, parent?.traceId);
      return own.length;
    };
    assert.deepStrictEqual(["many", "large", "failing", "left"].map(splitFrom), [2, 1, 1, 1]);

    yield* child().pipe(Effect.withSpan("pass"), Spans.apart, Effect.withSpan("loop"));
    const [loop, pass, inPass] = spans.slice(-3);
    assert.isDefined(loop);
    assert.deepStrictEqual(
      pass?.links.map(({ span, attributes }) => [span.spanId, attributes]),
      [[loop.spanId, { [Spans.STARTED_BY]: loop.traceId }]],
    );
    assert.deepStrictEqual(inPass?.links, []);

    yield* TestClock.adjust("1 minute");
    assert.sameDeepMembers(logged, [
      [["trace.split"], { parent: "many", child: "child", reason: "full", spans: 2 }],
      [["trace.split"], { parent: "large", child: "child", reason: "full", spans: 1 }],
      [["trace.split"], { parent: "failing", child: "child", reason: "full", spans: 1 }],
      [["trace.split"], { parent: "left", child: "child", reason: "late", spans: 1 }],
    ]);
    const metrics = yield* Metric.snapshot;
    const counted = Arr.filter(metrics, ({ id }) => id === "alloco_traces_split_total");
    assert.deepInclude(
      Arr.map(counted, ({ attributes, state }) => ({ attributes, state })),
      { attributes: { parent: "many", reason: "full" }, state: { count: 2, incremental: true } },
    );
  }).pipe(Effect.provide(layer), Effect.provideService(Metric.MetricRegistry, new Map()));
});
