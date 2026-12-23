import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";

import * as Lease from "#locks/Lease.ts";
import * as LockOrder from "#locks/LockOrder.ts";

import * as Attached from "./Attached.ts";
import * as Background from "./Background.ts";
import * as Bounded from "./Bounded.ts";
import * as Loops from "./Loops.ts";
import * as Spans from "./Spans.ts";

const recording = () => {
  const spans: Array<Tracer.Span> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  const named = (name: string) => spans.filter((span) => span.name === name);
  const parentOf = (name: string) =>
    named(name).map((span) => Option.getOrUndefined(Option.map(span.parent, (parent) => parent)));
  return { spans, named, parentOf, run: Effect.withTracer(tracer) };
};

/** The names of the spans each span named `name` links back to. */
const startedBy = (recorded: ReturnType<typeof recording>, name: string) =>
  recorded
    .named(name)
    .map((span) => span.links.filter(Spans.isStartedBy).map((link) => nameOf(link.span)));

const nameOf = (span: Tracer.AnySpan | undefined) =>
  span?._tag === "Span" ? span.name : undefined;

/** Each way to start a background fiber, as a function from the work to its fiber. */
const starts = {
  forkScoped: (work: Effect.Effect<void>) => Background.forkScoped(work),
  forkIn: (work: Effect.Effect<void>) =>
    Effect.flatMap(Effect.scope, (scope) => Background.forkIn(scope)(work)),
  forkDetach: (work: Effect.Effect<void>) => Background.forkDetach()(work),
  run: (work: Effect.Effect<void>) =>
    Effect.flatMap(FiberMap.make<string>(), (map) => Background.run(map, "key")(work)),
  runOnly: (work: Effect.Effect<void>) =>
    Effect.flatMap(FiberHandle.make(), (handle) => Background.runOnly(handle)(work)),
} as const;

describe("Background", () => {
  it.effect.each(Object.entries(starts))("%s leaves the span it is started under", ([, start]) =>
    Effect.gen(function* () {
      const recorded = recording();
      yield* start(Effect.void.pipe(Effect.withSpan("work"))).pipe(
        Effect.flatMap(Fiber.join),
        Effect.withSpan("starter"),
        Effect.scoped,
        recorded.run,
      );
      assert.deepStrictEqual(recorded.parentOf("work"), [undefined]);
      assert.notStrictEqual(
        recorded.named("work")[0]?.traceId,
        recorded.named("starter")[0]?.traceId,
      );
    }),
  );

  it.effect("links a named fiber to the span that started it, and keeps its own spans", () =>
    Effect.gen(function* () {
      const recorded = recording();
      yield* Background.forkScoped(Effect.void.pipe(Effect.withSpan("step")), {
        trace: "operation",
      }).pipe(Effect.flatMap(Fiber.join), Effect.withSpan("request"), Effect.scoped, recorded.run);
      const [operation] = recorded.named("operation");
      const [request] = recorded.named("request");
      assert.deepStrictEqual(recorded.parentOf("operation"), [undefined]);
      assert.deepStrictEqual(recorded.parentOf("step").map(nameOf), ["operation"]);
      assert.isDefined(request);
      assert.deepStrictEqual(
        operation?.links.map((link) => ({ to: link.span.spanId, attributes: link.attributes })),
        [{ to: request.spanId, attributes: { [Spans.STARTED_BY]: request.traceId } }],
      );
    }),
  );

  it.effect("gives what it later starts nothing to link back to", () =>
    Effect.gen(function* () {
      const recorded = recording();
      const later = Effect.void.pipe(Effect.withSpan("plain"), Spans.ownTrace("later"));
      yield* Background.forkScoped(later).pipe(
        Effect.flatMap(Fiber.join),
        Effect.withSpan("starter"),
        Effect.scoped,
        recorded.run,
      );
      assert.deepStrictEqual(recorded.named("later")[0]?.links, []);
      assert.deepStrictEqual(recorded.named("plain")[0]?.links, []);
    }),
  );

  it.effect("holds none of the locks held where it is started", () =>
    Effect.gen(function* () {
      // Taking a lower-ranked lock while holding a higher one is a defect.
      const lower = LockOrder.holding(LockOrder.Locks.unit)(Effect.void);
      const exit = yield* Background.forkScoped(lower).pipe(
        Effect.flatMap(Fiber.await),
        LockOrder.holding(LockOrder.Locks.gatewayRuntime),
        Effect.scoped,
      );
      assert.isTrue(Exit.isSuccess(exit));
    }),
  );
});

describe("Spans.services", () => {
  it("neither background work nor a saved context keeps a lease", () => {
    const lock = Lease.keyed(LockOrder.Locks.unit);
    const forked = lock.withKey<string, Fiber.Fiber<string>, never>("a", (a) =>
      // @ts-expect-error -- a detached fiber may run after the key is released.
      // @effect-diagnostics-next-line missingEffectContext:off
      Background.forkDetach()(a.value),
    );
    const capture = Spans.services<Lease.Lifetime>();
    // @ts-expect-error -- a saved context cannot provide the lock again.
    const replay: Effect.Effect<Context.Context<Lease.Lifetime>, never, Lease.Lifetime> = capture;
    assert.isTrue([forked, replay].every(Effect.isEffect));
  });

  class Greeting extends Context.Service<Greeting, string>()("test/fibers/Greeting") {}

  it.effect("captures the services, without the span or the locks held where it is captured", () =>
    Effect.gen(function* () {
      const recorded = recording();
      const captured = yield* Spans.services<Greeting>().pipe(
        LockOrder.holding(LockOrder.Locks.gatewayRuntime),
        Effect.withSpan("make"),
        Effect.provideService(Greeting, "hello"),
        recorded.run,
      );
      assert.strictEqual(Context.get(captured, Greeting), "hello");
      // Replayed later: its spans start a trace, and a lower-ranked lock is no defect.
      const exit = yield* Effect.void.pipe(
        Effect.withSpan("later"),
        LockOrder.holding(LockOrder.Locks.unit),
        Effect.provide(captured),
        Effect.exit,
        recorded.run,
      );
      assert.isTrue(Exit.isSuccess(exit));
      assert.deepStrictEqual(recorded.parentOf("later"), [undefined]);
    }),
  );

  it.effect("captures no link to the span a loop or fiber it is captured in left", () =>
    Effect.gen(function* () {
      const recorded = recording();
      const captured = yield* Spans.services<never>().pipe(
        Spans.apart,
        Effect.withSpan("make"),
        recorded.run,
      );
      yield* Effect.void.pipe(Spans.ownTrace("later"), Effect.provide(captured), recorded.run);
      assert.deepStrictEqual(
        recorded.named("later").map((span) => span.links.length),
        [0],
      );
    }),
  );
});

describe("Attached", () => {
  it.effect("keeps a companion in the work's trace and ends it with the work", () =>
    Effect.gen(function* () {
      const recorded = recording();
      const started = yield* Deferred.make<void>();
      const ended = yield* Ref.make(false);
      const companion = Deferred.succeed(started, undefined).pipe(
        Effect.withSpan("companion"),
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Ref.set(ended, true)),
      );
      yield* Deferred.await(started).pipe(
        Attached.alongside(companion),
        Effect.withSpan("work"),
        recorded.run,
      );
      assert.deepStrictEqual(recorded.parentOf("companion").map(nameOf), ["work"]);
      const stopped = yield* Ref.get(ended);
      assert.isTrue(stopped);
    }),
  );

  it.effect("leaves the scope its work runs in alone", () =>
    Effect.gen(function* () {
      const closed = yield* Ref.make(false);
      const work = Effect.addFinalizer(() => Ref.set(closed, true));
      // What the work acquired lives on in the caller's scope, past its companions.
      const after = yield* work.pipe(
        Attached.alongside(Effect.never),
        Effect.andThen(Attached.during(Effect.never, () => work)),
        Effect.andThen(Ref.get(closed)),
        Effect.scoped,
      );
      assert.isFalse(after);
      const outside = yield* Ref.get(closed);
      assert.isTrue(outside);
    }),
  );

  it.effect("hands over the companion's fiber and ends it once it was used", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const ended = yield* Ref.make(false);
      const companion = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Ref.set(ended, true)),
      );
      const polled = yield* Attached.during(companion, (fiber) =>
        Effect.as(Deferred.await(started), fiber.pollUnsafe()),
      );
      assert.isUndefined(polled);
      const stopped = yield* Ref.get(ended);
      assert.isTrue(stopped);
    }),
  );
});

describe("Loops", () => {
  it.effect("gives each pass of a loop inside a span its own trace", () =>
    Effect.gen(function* () {
      const recorded = recording();
      const passes = yield* Ref.make(0);
      const pass = Ref.updateAndGet(passes, (n) => n + 1).pipe(
        Effect.withSpan("pass"),
        Effect.flatMap((n) => (n === 3 ? Effect.fail("done") : Effect.void)),
      );
      yield* Loops.forever(pass).pipe(Effect.ignore, Effect.withSpan("loop"), recorded.run);
      assert.deepStrictEqual(recorded.parentOf("pass"), [undefined, undefined, undefined]);
      assert.strictEqual(new Set(recorded.named("pass").map((span) => span.traceId)).size, 3);
    }),
  );

  it.effect("links a trace started inside a pass to the span the loop is in", () =>
    Effect.gen(function* () {
      const recorded = recording();
      yield* Effect.void.pipe(
        Spans.ownTrace("command"),
        Loops.repeat({ times: 1 }),
        Effect.withSpan("session"),
        recorded.run,
      );
      const [session] = recorded.named("session");
      assert.isDefined(session);
      assert.deepStrictEqual(
        recorded.named("command").map((span) => span.links.map((link) => link.span.spanId)),
        [[session.spanId], [session.spanId]],
      );
      assert.deepStrictEqual(recorded.parentOf("command"), [undefined, undefined]);
    }),
  );

  it.effect("repeats as Effect.repeat does, each pass outside the span", () =>
    Effect.gen(function* () {
      const recorded = recording();
      const passes = yield* Ref.make(0);
      const last = yield* Ref.updateAndGet(passes, (n) => n + 1).pipe(
        Effect.withSpan("pass"),
        Loops.repeat({ until: (n) => n === 3 }),
        Effect.withSpan("loop"),
        recorded.run,
      );
      assert.strictEqual(last, 3);
      assert.deepStrictEqual(recorded.parentOf("pass"), [undefined, undefined, undefined]);
    }),
  );

  it.effect("handles each element of a stream outside the span it is read in", () =>
    Effect.gen(function* () {
      const recorded = recording();
      const seen: Array<number> = [];
      yield* Stream.make(1, 2, 3).pipe(
        Loops.each((n) => Effect.sync(() => seen.push(n)).pipe(Effect.withSpan("handle"))),
        Effect.withSpan("consume"),
        recorded.run,
      );
      assert.deepStrictEqual(seen, [1, 2, 3]);
      assert.deepStrictEqual(recorded.parentOf("handle"), [undefined, undefined, undefined]);
      assert.strictEqual(new Set(recorded.named("handle").map((span) => span.traceId)).size, 3);
    }),
  );

  it.effect("stops reading a stream that ends when its handler says so, inside the span", () =>
    Effect.gen(function* () {
      const recorded = recording();
      const seen: Array<number> = [];
      yield* Bounded.eachWhile(Stream.make(1, 2, 3), (n) =>
        Effect.sync(() => seen.push(n) < 2).pipe(Effect.withSpan("handle")),
      ).pipe(Effect.withSpan("consume"), recorded.run);
      assert.deepStrictEqual(seen, [1, 2]);
      assert.deepStrictEqual(recorded.parentOf("handle").map(nameOf), ["consume", "consume"]);
    }),
  );

  it.effect("fails with what a stream's handler fails with", () =>
    Effect.gen(function* () {
      const exit = yield* Loops.each(Stream.make(1, 2), (n) =>
        n === 2 ? Effect.fail("second") : Effect.void,
      ).pipe(Effect.exit);
      assert.deepStrictEqual(exit, Exit.fail("second"));
    }),
  );

  it.effect("keeps every try of a retry with a limit in the trace", () =>
    Effect.gen(function* () {
      const recorded = recording();
      const tries = yield* Ref.make(0);
      const last = yield* Ref.updateAndGet(tries, (n) => n + 1).pipe(
        Effect.flatMap((n) => Effect.fail(`try ${n}`)),
        Effect.withSpan("try"),
        Bounded.retry({ times: 2 }),
        Effect.withSpan("request"),
        Effect.flip,
        recorded.run,
      );
      assert.strictEqual(last, "try 3");
      assert.deepStrictEqual(recorded.parentOf("try").map(nameOf), [
        "request",
        "request",
        "request",
      ]);
    }),
  );

  it.effect("keeps only the first try of a retry without a limit in the trace", () =>
    Effect.gen(function* () {
      const recorded = recording();
      const tries = yield* Ref.make(0);
      const tried = Ref.updateAndGet(tries, (n) => n + 1).pipe(
        Effect.filterOrFail(
          (n) => n >= 3,
          () => "full" as const,
        ),
        Effect.withSpan("try"),
        Loops.retry({ while: (error) => error === "full" }),
        Effect.withSpan("request"),
        recorded.run,
      );
      const first = yield* tried;
      assert.strictEqual(first, 3);
      assert.deepStrictEqual(recorded.parentOf("try").map(nameOf), [
        "request",
        undefined,
        undefined,
      ]);
      assert.deepStrictEqual(startedBy(recorded, "try"), [[], ["request"], ["request"]]);
      // Run again, it starts over: the first try is in the trace once more.
      yield* Ref.set(tries, 2);
      const again = yield* tried;
      assert.strictEqual(again, 3);
      assert.deepStrictEqual(recorded.parentOf("try").map(nameOf).slice(3), ["request"]);
    }),
  );

  it.effect("links every trace a pass starts back to the span the loop left", () =>
    Effect.gen(function* () {
      const recorded = recording();
      yield* Effect.void.pipe(
        Effect.withSpan("inner"),
        Effect.withSpan("pass"),
        Loops.repeat({ times: 1 }),
        Effect.withSpan("loop"),
        recorded.run,
      );
      assert.deepStrictEqual(startedBy(recorded, "pass"), [["loop"], ["loop"]]);
      assert.deepStrictEqual(recorded.parentOf("inner").map(nameOf), ["pass", "pass"]);
    }),
  );

  it.effect("links a loop inside a loop to the nearest span left, not to both", () =>
    Effect.gen(function* () {
      const recorded = recording();
      yield* Effect.void.pipe(
        Effect.withSpan("inner pass"),
        Loops.repeat({ times: 0 }),
        Effect.withSpan("outer pass"),
        Loops.repeat({ times: 0 }),
        Effect.withSpan("loop"),
        recorded.run,
      );
      assert.deepStrictEqual(startedBy(recorded, "outer pass"), [["loop"]]);
      assert.deepStrictEqual(startedBy(recorded, "inner pass"), [["outer pass"]]);
    }),
  );

  it.effect("reads a stream that may never end outside the span, its stages too", () =>
    Effect.gen(function* () {
      const recorded = recording();
      yield* Stream.make(1, 2).pipe(
        Stream.mapEffect(() => Effect.void.pipe(Effect.withSpan("stage"))),
        Loops.each(() => Effect.void),
        Effect.withSpan("consume"),
        recorded.run,
      );
      assert.deepStrictEqual(recorded.parentOf("stage"), [undefined, undefined]);
      assert.deepStrictEqual(startedBy(recorded, "stage"), [["consume"], ["consume"]]);
    }),
  );

  it.effect("asks a loop's `until` outside the span too", () =>
    Effect.gen(function* () {
      const recorded = recording();
      yield* Effect.void.pipe(
        Loops.repeat({ until: () => Effect.succeed(true).pipe(Effect.withSpan("asked")) }),
        Effect.withSpan("loop"),
        recorded.run,
      );
      assert.deepStrictEqual(recorded.parentOf("asked"), [undefined]);
    }),
  );

  it.effect("leaves the scope a pass runs in alone", () =>
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const seen = yield* Loops.repeat({ times: 0 })(Effect.scope);
      assert.strictEqual(seen, scope);
      yield* Scope.addFinalizer(scope, Effect.void);
    }),
  );
});
