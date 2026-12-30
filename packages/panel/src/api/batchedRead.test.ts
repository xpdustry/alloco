import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { batchedRead } from "./batchedRead.ts";

const reader = () => {
  const asked: Array<string> = [];
  const read = batchedRead({
    one: (id: string) => {
      asked.push(id);
      return id === "gone" ? Effect.fail({ title: "Not found", status: 404 }) : Effect.succeed(id);
    },
    many: (ids) => {
      asked.push(ids.join("+"));
      return Effect.succeed(ids.filter((id) => id !== "gone").map((id) => [id, id] as const));
    },
  });
  const all = Effect.fnUntraced(function* (ids: ReadonlyArray<string>) {
    const fiber = yield* Effect.forkChild(
      Effect.forEach(ids, (id) => Effect.result(read(id)), { concurrency: "unbounded" }),
    );
    yield* TestClock.adjust("20 millis");
    const results = yield* Fiber.join(fiber);
    return results.map((result) =>
      result._tag === "Success" ? result.success : result.failure.status,
    );
  });
  return { asked, all };
};

it.effect("asks for several at once, and alone for what was left out", () =>
  Effect.gen(function* () {
    const { asked, all } = reader();
    const several = yield* all(["a", "b", "a", "gone"]);
    assert.deepStrictEqual(several, ["a", "b", "a", 404]);
    assert.deepStrictEqual(asked, ["a+b+gone", "gone"]);
    const single = yield* all(["a"]);
    assert.deepStrictEqual(single, ["a"]);
    assert.deepStrictEqual(asked, ["a+b+gone", "gone", "a"]);
  }),
);

it.effect("stops once nobody waits, and goes on while someone does", () =>
  Effect.gen(function* () {
    const ended: Array<string> = [];
    const read = batchedRead({
      one: (id: string) => Effect.succeed(id),
      many: (ids) =>
        Effect.sleep("1 second").pipe(
          Effect.as(ids.map((id) => [id, id] as const)),
          Effect.onExit(({ _tag }) => Effect.sync(() => ended.push(_tag))),
        ),
    });
    const start = Effect.forEach(["a", "b"], (id) => Effect.forkChild(read(id)), {
      concurrency: 1,
    });
    const [first, second] = yield* start;
    yield* TestClock.adjust("20 millis");
    if (first === undefined || second === undefined) return assert.fail("two reads");
    yield* Fiber.interrupt(first);
    yield* TestClock.adjust("1 second");
    const kept = yield* Fiber.join(second);
    assert.strictEqual(kept, "b");
    const leaving = yield* start;
    yield* TestClock.adjust("20 millis");
    yield* Fiber.interruptAll(leaving);
    yield* TestClock.adjust("1 millis");
    assert.deepStrictEqual(ended, ["Success", "Failure"]);
  }),
);

it.effect("stops asking alone for one nobody waits for, once the others have their answer", () =>
  Effect.gen(function* () {
    const alone: Array<string> = [];
    const read = batchedRead({
      one: (id: string) =>
        Effect.sync(() => alone.push(`${id} sent`)).pipe(
          Effect.andThen(Effect.sleep("1 second")),
          Effect.as(id),
          Effect.onExit(({ _tag }) => Effect.sync(() => alone.push(`${id} ${_tag}`))),
        ),
      many: (ids) =>
        Effect.as(
          Effect.sleep("1 second"),
          ids.filter((id) => id === "a").map((id) => [id, id] as const),
        ),
    });
    const [a, gone, slow] = [
      yield* Effect.forkChild(read("a")),
      yield* Effect.forkChild(read("gone")),
      yield* Effect.forkChild(read("slow")),
    ];
    yield* TestClock.adjust("20 millis");
    yield* Fiber.interrupt(gone);
    yield* TestClock.adjust("1 second");
    const answered = yield* Fiber.join(a);
    assert.strictEqual(answered, "a");
    yield* Fiber.interrupt(slow);
    yield* TestClock.adjust("1 millis");
    assert.deepStrictEqual(alone, ["slow sent", "slow Failure"]);
  }),
);

it.effect("keeps what one hundred answered when the next fails", () =>
  Effect.gen(function* () {
    const read = batchedRead({
      one: (id: string) => Effect.succeed(id),
      many: (ids) =>
        ids.includes("100")
          ? Effect.fail({ title: "Busy", status: 503 })
          : Effect.succeed(ids.map((id) => [id, id] as const)),
    });
    const fiber = yield* Effect.forkChild(
      Effect.forEach(Arr.range(0, 149), (id) => Effect.result(read(String(id))), {
        concurrency: "unbounded",
      }),
    );
    yield* TestClock.adjust("20 millis");
    const results = yield* Fiber.join(fiber);
    assert.deepStrictEqual(
      results.map(({ _tag }) => _tag === "Success"),
      Arr.makeBy(150, (id) => id < 100),
    );
  }),
);

it.effect("does not keep what it has waiting for what it asks alone", () =>
  Effect.gen(function* () {
    const read = batchedRead({
      one: (id: string) => Effect.as(Effect.sleep("1 minute"), id),
      many: (ids) =>
        Effect.succeed(ids.filter((id) => id === "known").map((id) => [id, id] as const)),
    });
    const slow = yield* Effect.forEach(["a", "b", "c", "d"], (id) => Effect.forkChild(read(id)), {
      concurrency: 1,
    });
    const known = yield* Effect.forkChild(read("known"));
    yield* TestClock.adjust("20 millis");
    assert.isDefined(known.pollUnsafe());
    yield* Fiber.interruptAll(slow);
  }),
);
