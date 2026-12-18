import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as TraceBudget from "./TraceBudget.ts";

const recording = () => {
  const spans: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  return { spans, tracer };
};

const budgeted = (maxSpans: number, maxTraces?: number) => {
  const { spans, tracer } = recording();
  const splits: Array<TraceBudget.Split> = [];
  const wrapped = TraceBudget.wrap(tracer, {
    maxSpans,
    maxTraces,
    onSplit: (split) => splits.push(split),
  });
  const named = (name: string) => Arr.filter(spans, (span) => span.name === name);
  return { spans, splits, named, run: Effect.withTracer(wrapped) };
};

/** A loop that outlives its span: every tick is traced under it. */
const loop = (ticks: number) =>
  Effect.forEach(Arr.range(1, ticks), () => Effect.void.pipe(Effect.withSpan("tick")), {
    concurrency: 1,
    discard: true,
  }).pipe(Effect.withSpan("loop"));

describe("TraceBudget", () => {
  it.effect("leaves a trace within its budget alone", () =>
    Effect.gen(function* () {
      const traced = budgeted(10);
      yield* loop(9).pipe(traced.run);
      const [root] = traced.named("loop");
      assert.isDefined(root);
      for (const tick of traced.named("tick")) assert.strictEqual(tick.traceId, root.traceId);
      assert.deepStrictEqual(traced.splits, []);
    }),
  );

  it.effect("starts a linked trace for each span past the budget, and reports who to fix", () =>
    Effect.gen(function* () {
      const traced = budgeted(10);
      yield* loop(12).pipe(traced.run);
      const [root] = traced.named("loop");
      assert.isDefined(root);
      const ticks = traced.named("tick");
      // The loop span and 9 ticks fill the budget of 10.
      const joined = Arr.filter(ticks, (tick) => tick.traceId === root.traceId);
      const split = Arr.filter(ticks, (tick) => tick.traceId !== root.traceId);
      assert.strictEqual(joined.length, 9);
      assert.strictEqual(split.length, 3);
      for (const tick of split) {
        assert.isTrue(Option.isNone(tick.parent));
        assert.deepStrictEqual(
          tick.links.map((link) => [link.span.spanId, link.attributes[TraceBudget.SPLIT_LINK]]),
          [[root.spanId, root.traceId]],
        );
      }
      assert.strictEqual(new Set(split.map((tick) => tick.traceId)).size, 3);
      assert.deepStrictEqual(traced.splits, [
        { parent: "loop", child: "tick", reason: "full" },
        { parent: "loop", child: "tick", reason: "full" },
        { parent: "loop", child: "tick", reason: "full" },
      ]);
    }),
  );

  it.effect("keeps what a split span does in its new trace", () =>
    Effect.gen(function* () {
      const traced = budgeted(2);
      const step = Effect.void.pipe(Effect.withSpan("query"), Effect.withSpan("step"));
      yield* Effect.forEach(Arr.range(1, 3), () => step, { concurrency: 1, discard: true }).pipe(
        Effect.withSpan("loop"),
        traced.run,
      );
      const last = traced.named("step").at(-1);
      const query = traced.named("query").at(-1);
      assert.isDefined(last);
      assert.isDefined(query);
      assert.isTrue(Option.isNone(last.parent));
      assert.strictEqual(query.traceId, last.traceId);
    }),
  );

  it.effect("forgets the least recently extended trace once it counts too many", () =>
    Effect.gen(function* () {
      const traced = budgeted(2, 1);
      const child = Effect.void.pipe(Effect.withSpan("child"));
      // "first" and its child fill the budget; another trace then pushes "first" out, so its
      // count restarts and its next child joins it instead of splitting.
      yield* Effect.gen(function* () {
        yield* child;
        yield* Effect.void.pipe(Effect.withSpan("other", { root: true }));
        yield* child;
      }).pipe(Effect.withSpan("first"), traced.run);
      const [first] = traced.named("first");
      assert.isDefined(first);
      for (const span of traced.named("child")) assert.strictEqual(span.traceId, first.traceId);
      assert.deepStrictEqual(traced.splits, []);
    }),
  );

  it.effect("starts a linked trace for a span whose ancestor ended long before, at once", () =>
    Effect.gen(function* () {
      const traced = budgeted(1000);
      // Spans start at the clock's time; at 0 nothing can be told late.
      yield* TestClock.adjust("1 minute");
      const ticks = yield* Queue.unbounded<void>();
      const ticked = yield* Queue.unbounded<void>();
      const tick = Effect.void.pipe(
        Effect.withSpan("tick"),
        Effect.andThen(Queue.offer(ticked, undefined)),
      );
      yield* Effect.forever(Effect.andThen(Queue.take(ticks), tick)).pipe(
        Effect.forkScoped,
        Effect.withSpan("make"),
        traced.run,
      );
      yield* Queue.offer(ticks, undefined);
      yield* Queue.take(ticked);
      yield* TestClock.adjust("31 seconds");
      yield* Queue.offer(ticks, undefined);
      yield* Queue.take(ticked);
      const [make] = traced.named("make");
      const [soon, late] = traced.named("tick");
      assert.isDefined(make);
      assert.isDefined(soon);
      assert.isDefined(late);
      assert.strictEqual(soon.traceId, make.traceId);
      assert.notStrictEqual(late.traceId, make.traceId);
      assert.deepStrictEqual(
        late.links.map((link) => link.span.spanId),
        [make.spanId],
      );
      assert.deepStrictEqual(traced.splits, [{ parent: "make", child: "tick", reason: "late" }]);
    }),
  );

  it.effect("links a request to the trace context it came with, rather than joining it", () =>
    Effect.gen(function* () {
      const traced = budgeted(1000);
      const inbound = Tracer.externalSpan({ traceId: "a".repeat(32), spanId: "b".repeat(16) });
      yield* Effect.void.pipe(Effect.withSpan("GET", { parent: inbound }), traced.run);
      const [request] = traced.named("GET");
      assert.isDefined(request);
      assert.isTrue(Option.isNone(request.parent));
      assert.notStrictEqual(request.traceId, inbound.traceId);
      assert.deepStrictEqual(
        request.links.map((link) => [link.span.spanId, link.attributes[TraceBudget.INBOUND_LINK]]),
        [[inbound.spanId, inbound.traceId]],
      );
      assert.deepStrictEqual(traced.splits, []);
    }),
  );

  it.effect("never splits a span that asked for a trace of its own", () =>
    Effect.gen(function* () {
      const traced = budgeted(1);
      yield* Effect.void.pipe(
        Effect.withSpan("own", { root: true }),
        Effect.withSpan("loop"),
        traced.run,
      );
      const [own] = traced.named("own");
      assert.isDefined(own);
      assert.deepStrictEqual(own.links, []);
      assert.deepStrictEqual(traced.splits, []);
    }),
  );
});
