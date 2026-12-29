import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";

import * as Lease from "#locks/Lease.ts";
import * as LockOrder from "#locks/LockOrder.ts";

import * as Attached from "./Attached.ts";
import * as Background from "./Background.ts";
import * as Bounded from "./Bounded.ts";
import * as Loops from "./Loops.ts";
import * as Spans from "./Spans.ts";

/** Runs `effect` in a span named `starter`, and tells each span's parent and links by name. */
const traced = Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
  const spans: Array<Tracer.Span> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  yield* effect.pipe(Effect.withSpan("starter"), Effect.withTracer(tracer));
  const nameOf = (span: Tracer.AnySpan) => (span._tag === "Span" ? span.name : "");
  const named = (name: string) => spans.filter((span) => span.name === name);
  return {
    parents: (name: string) =>
      named(name).map((span) => Option.getOrNull(Option.map(span.parent, nameOf))),
    links: (name: string) => named(name).map((span) => span.links.map(({ span }) => nameOf(span))),
    traces: (name: string) => new Set(named(name).map((span) => span.traceId)).size,
  };
});

const work = Effect.withSpan(Effect.void, "work");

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
  it.effect.each(Object.entries(starts))("%s leaves the span and the locks", ([, start]) =>
    Effect.gen(function* () {
      // Taking a lower-ranked lock while holding a higher one is a defect.
      const locking = LockOrder.holding(LockOrder.Locks.unit)(work);
      const spans = yield* start(locking).pipe(
        Effect.flatMap(Fiber.join),
        LockOrder.holding(LockOrder.Locks.gatewayRuntime),
        Effect.scoped,
        traced,
      );
      assert.deepStrictEqual(spans.parents("work"), [null]);
      assert.deepStrictEqual(spans.links("work"), [[]]);
    }),
  );

  it.effect("links a named fiber to the span that started it, and keeps its own spans", () =>
    Effect.gen(function* () {
      const spans = yield* Background.forkScoped(work, { trace: "operation" }).pipe(
        Effect.flatMap(Fiber.join),
        Effect.scoped,
        traced,
      );
      assert.deepStrictEqual(spans.parents("operation"), [null]);
      assert.deepStrictEqual(spans.links("operation"), [["starter"]]);
      assert.deepStrictEqual(spans.parents("work"), ["operation"]);
    }),
  );

  it("keeps no lease, nor does a saved context", () => {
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
});

class Greeting extends Context.Service<Greeting, string>()("test/fibers/Greeting") {}

it.effect("Spans.services captures the services, without the span or the locks held there", () =>
  Effect.gen(function* () {
    const spans = yield* Spans.services<Greeting>().pipe(
      LockOrder.holding(LockOrder.Locks.gatewayRuntime),
      Effect.withSpan("make"),
      Effect.provideService(Greeting, "hello"),
      Effect.tap((captured) =>
        Effect.sync(() => assert.strictEqual(Context.get(captured, Greeting), "hello")),
      ),
      Effect.flatMap((captured) =>
        work.pipe(LockOrder.holding(LockOrder.Locks.unit), Effect.provide(captured)),
      ),
      traced,
    );
    assert.notDeepEqual(spans.parents("work"), ["make"]);
  }),
);

it.effect("Attached keeps a companion in the work's trace and ends it with the work", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const ended = yield* Ref.make(false);
    const companion = Deferred.succeed(started, undefined).pipe(
      Effect.withSpan("companion"),
      Effect.andThen(Effect.never),
      Effect.onInterrupt(() => Ref.set(ended, true)),
    );
    const closed = yield* Ref.make(false);
    const spans = yield* Effect.addFinalizer(() => Ref.set(closed, true)).pipe(
      Effect.andThen(Deferred.await(started)),
      Attached.alongside(companion),
      // What the work acquired lives on in the caller's scope, past its companions.
      Effect.andThen(Effect.map(Ref.get(closed), (early) => assert.isFalse(early))),
      Effect.scoped,
      traced,
    );
    assert.deepStrictEqual(spans.parents("companion"), ["starter"]);
    const stopped = yield* Ref.get(ended);
    assert.isTrue(stopped);
  }),
);

describe("Loops", () => {
  const thrice = Effect.map(Ref.make(0), (passes) =>
    Effect.withSpan(
      Ref.updateAndGet(passes, (n) => n + 1),
      "pass",
    ),
  );

  it.effect.each([
    [
      "forever",
      (pass: Effect.Effect<number>) =>
        pass.pipe(
          Effect.flatMap((n) => (n === 3 ? Effect.fail("done") : Effect.void)),
          Loops.forever,
          Effect.ignore,
        ),
    ],
    ["repeat", (pass: Effect.Effect<number>) => pass.pipe(Loops.repeat({ until: (n) => n === 3 }))],
    ["each", (pass: Effect.Effect<number>) => Loops.each(Stream.make(1, 2, 3), () => pass)],
  ] as const)("%s gives each pass a trace of its own", ([, loop]) =>
    Effect.gen(function* () {
      const spans = yield* traced(Effect.flatMap(thrice, loop));
      assert.deepStrictEqual(spans.parents("pass"), [null, null, null]);
      assert.strictEqual(spans.traces("pass"), 3);
      assert.deepStrictEqual(spans.links("pass"), [["starter"], ["starter"], ["starter"]]);
    }),
  );

  it.effect("keeps every try of a limited retry in the trace, and one of an endless one", () =>
    Effect.gen(function* () {
      const failing = Effect.map(
        thrice,
        Effect.filterOrFail(
          (n) => n === 3,
          () => "full",
        ),
      );
      const bounded = yield* traced(Effect.flatMap(failing, Bounded.retry({ times: 2 })));
      assert.deepStrictEqual(bounded.parents("pass"), ["starter", "starter", "starter"]);
      const endless = yield* traced(Effect.flatMap(failing, Loops.retry({ times: 9 })));
      assert.deepStrictEqual(endless.parents("pass"), ["starter", null, null]);
      assert.deepStrictEqual(endless.links("pass"), [[], ["starter"], ["starter"]]);
    }),
  );

  it.effect("fails with what a stream's handler fails with", () =>
    Effect.gen(function* () {
      const failed = yield* Effect.flip(
        Loops.each(Stream.make(1, 2), (n) => (n === 2 ? Effect.fail("second") : Effect.void)),
      );
      assert.strictEqual(failed, "second");
    }),
  );
});
