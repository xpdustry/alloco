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

it.effect("splits a trace that grows too large, with links and a report", () => {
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
    const large = child({ text: "x".repeat(1_100_000) });
    yield* Effect.andThen(large, large).pipe(Effect.andThen(child()), Effect.withSpan("large"));
    const failing = Effect.die(new Error("x".repeat(1_100_000))).pipe(
      Effect.withSpan("child"),
      Effect.exit,
    );
    yield* Effect.andThen(failing, child()).pipe(Effect.withSpan("failing"));
    const open = Effect.yieldNow.pipe(Effect.withSpan("child"));
    yield* Effect.replicateEffect(open, 7000, { concurrency: "unbounded", discard: true }).pipe(
      Effect.withSpan("open"),
    );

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
    assert.deepStrictEqual(["large", "failing"].map(splitFrom), [1, 1]);
    const apart = splitFrom("open");
    assert.isAbove(apart, 0);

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
      [["trace.split"], { parent: "large", child: "child", spans: 1 }],
      [["trace.split"], { parent: "failing", child: "child", spans: 1 }],
      [["trace.split"], { parent: "open", child: "child", spans: apart }],
    ]);
    const metrics = yield* Metric.snapshot;
    const counted = Arr.filter(metrics, ({ id }) => id === "alloco_traces_split_total");
    assert.deepInclude(
      Arr.map(counted, ({ attributes, state }) => ({ attributes, state })),
      { attributes: { parent: "large" }, state: { count: 1, incremental: true } },
    );
  }).pipe(Effect.provide(layer), Effect.provideService(Metric.MetricRegistry, new Map()));
});
