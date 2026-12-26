import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { Query } from "effect/ui";

import type { Change } from "./changes.ts";
import { CursorSync } from "./CursorSync.ts";
import { jittered } from "./jittered.ts";
import { live, tracked } from "./tracked.ts";

class Refusal extends Schema.TaggedError<Refusal>()("Refusal", {
  title: Schema.String,
  status: Schema.Finite,
}) {}

class GetItem extends Query.Service<GetItem>()("test/GetItem", {
  args: { item: Schema.Finite, part: Schema.optionalKey(Schema.String) },
  success: Schema.Struct({ cursor: Schema.String }),
  error: Refusal,
  ...live,
}) {
  static readonly layerLive = tracked(GetItem, {
    shape: "one",
    topics: ["unit"],
    ids: (_, { item }) => [`${item}`],
    cursor: ({ cursor }) => cursor,
  });
}

class Source extends Context.Service<
  Source,
  {
    readonly seq: Ref.Ref<number>;
    readonly reads: Ref.Ref<ReadonlyArray<number>>;
    readonly cut: Ref.Ref<number>;
    readonly fault: Ref.Ref<Refusal | null>;
  }
>()("test/Source") {
  static readonly layer = Layer.effect(
    Source,
    Effect.gen(function* () {
      return Source.of({
        seq: yield* Ref.make(1),
        reads: yield* Ref.make<ReadonlyArray<number>>([]),
        cut: yield* Ref.make(0),
        fault: yield* Ref.make<Refusal | null>(null),
      });
    }),
  );
}

const Fetcher = GetItem.toLayer(
  Effect.map(
    Source,
    ({ seq, reads, cut, fault }) =>
      ({ item }) =>
        Effect.gen(function* () {
          yield* Ref.update(reads, Arr.append(item));
          const at = yield* Ref.get(seq);
          yield* Effect.sleep("20 millis").pipe(
            Effect.onInterrupt(() => Ref.update(cut, (count) => count + 1)),
          );
          const refusal = yield* Ref.get(fault);
          if (refusal !== null) return yield* refusal;
          return { cursor: `boot:${at}` };
        }),
  ),
);

const SyncTest = GetItem.layerLive.pipe(
  Layer.provide(Fetcher),
  Layer.provideMerge(CursorSync.layer),
  Layer.provideMerge(Layer.mergeAll(Query.layer(), Source.layer)),
);

const everything: Change = { topic: "everything", ids: [], resource: null };

const watch = (args: typeof GetItem.args.Type) =>
  GetItem.changes(args).pipe(Stream.runDrain, Effect.forkScoped);

const pass = (steps: number) => Effect.repeat(TestClock.adjust("10 millis"), { times: steps - 1 });

const change = Effect.fn(function* (about: Change) {
  const { seq } = yield* Source;
  const { advance } = yield* CursorSync;
  const at = yield* Ref.updateAndGet(seq, (held) => held + 1);
  yield* advance(`boot:${at}`, about);
});

layer(SyncTest, { buildPerTest: true })("CursorSync", (it) => {
  it.effect("gives eight entries in a burst an equal share of the refetches", () =>
    Effect.gen(function* () {
      const { reads, cut } = yield* Source;
      const items = Arr.range(1, 8);
      yield* Effect.forEach(items, (item) => watch({ item }), { concurrency: 1 });
      yield* pass(20);
      yield* Ref.set(reads, []);

      for (let event = 0; event < 80; event += 1) {
        yield* change(everything);
        yield* pass(5);
      }
      const during = yield* Ref.get(reads);
      const counts = items.map((item) => during.filter((each) => each === item).length);
      assert.isAtMost(Math.max(...counts) - Math.min(...counts), 1, counts.join(" "));
      assert.isAtLeast(Math.min(...counts), 2, counts.join(" "));

      yield* pass(400);
      const settled = yield* Ref.get(reads);
      assert.sameMembers(Arr.takeRight(settled, 8), items, "every entry ends on the last event");
      yield* pass(100);
      const after = yield* Ref.get(reads);
      const cutOff = yield* Ref.get(cut);
      assert.lengthOf(after, settled.length);
      assert.strictEqual(cutOff, 0);
    }),
  );

  it.effect("tells queries apart by all their arguments", () =>
    Effect.gen(function* () {
      const { reads } = yield* Source;
      yield* watch({ item: 1 });
      yield* watch({ item: 1, part: "logs" });
      yield* pass(20);
      yield* Ref.set(reads, []);
      yield* change({ topic: "unit", ids: ["1"], resource: "1" });
      yield* pass(20);
      const after = yield* Ref.get(reads);
      assert.deepStrictEqual(after, [1, 1]);
    }),
  );

  it.effect("stops following an entry once the cache has dropped it", () =>
    Effect.gen(function* () {
      const { reads } = yield* Source;
      const { oldest } = yield* CursorSync;
      yield* Effect.scoped(Effect.andThen(watch({ item: 1 }), pass(20)));
      const before = yield* oldest;
      assert.strictEqual(before, "boot:1");
      yield* Effect.repeat(TestClock.adjust(Duration.minutes(5)), { times: 9 });
      const after = yield* oldest;
      const read = yield* Ref.get(reads);
      assert.isNull(after);
      assert.deepStrictEqual(read, [1]);
    }),
  );

  const DOWN = Refusal.make({ title: "Down", status: 503 });
  const FORBIDDEN = Refusal.make({ title: "Forbidden", status: 403 });

  it.effect("reads again by itself after the refetch for an event failed", () =>
    Effect.gen(function* () {
      const { reads, fault } = yield* Source;
      yield* watch({ item: 1 });
      yield* pass(20);
      yield* Ref.set(fault, DOWN);
      yield* change(everything);
      yield* pass(20);
      yield* Ref.set(fault, null);
      yield* Ref.set(reads, []);
      yield* pass(500);
      const after = yield* Ref.get(reads);
      assert.deepStrictEqual(after, [1]);
    }),
  );

  it.effect("slows down for a node that keeps failing, however many events come in", () =>
    Effect.gen(function* () {
      const { reads, fault } = yield* Source;
      yield* watch({ item: 1 });
      yield* pass(20);
      yield* Ref.set(fault, DOWN);
      yield* Ref.set(reads, []);
      yield* Effect.repeat(Effect.andThen(change(everything), pass(100)), { times: 599 });
      const during = yield* Ref.get(reads);
      assert.isAtLeast(during.length, 10);
      assert.isAtMost(during.length, 18);
    }),
  );

  it.effect("asks again for what the node refused only once an event is about it", () =>
    Effect.gen(function* () {
      const { reads, fault } = yield* Source;
      yield* watch({ item: 1 });
      yield* pass(20);
      yield* Ref.set(fault, FORBIDDEN);
      yield* change(everything);
      yield* pass(20);
      yield* Ref.set(fault, null);
      yield* Ref.set(reads, []);
      yield* Effect.repeat(TestClock.adjust("1 second"), { times: 299 });
      const quiet = yield* Ref.get(reads);
      assert.deepStrictEqual(quiet, []);
      yield* change(everything);
      yield* pass(20);
      const after = yield* Ref.get(reads);
      assert.deepStrictEqual(after, [1]);
    }),
  );

  const about = (id: string): Change => ({ topic: "unit", ids: [id], resource: id });

  it.effect("leaves a refused read alone while events are about other resources", () =>
    Effect.gen(function* () {
      const { reads, fault } = yield* Source;
      yield* Ref.set(fault, FORBIDDEN);
      yield* watch({ item: 1, part: "1" });
      yield* pass(20);
      for (let event = 0; event < 100; event += 1) {
        yield* change(about(`${event + 2}`));
        yield* pass(10);
      }
      const during = yield* Ref.get(reads);
      assert.deepStrictEqual(during, [1]);

      yield* change(about("1"));
      yield* pass(20);
      const named = yield* Ref.get(reads);
      assert.deepStrictEqual(named, [1, 1]);

      yield* Ref.set(fault, null);
      yield* change({ topic: "access", ids: [], resource: null });
      yield* pass(20);
      const granted = yield* Ref.get(reads);
      assert.deepStrictEqual(granted, [1, 1, 1]);
    }),
  );

  it.effect("paces what it reads again on a reconnect, without what was refused", () =>
    Effect.gen(function* () {
      const { reads, fault } = yield* Source;
      const { retryUnread } = yield* CursorSync;
      yield* Ref.set(fault, FORBIDDEN);
      yield* watch({ item: 0 });
      yield* pass(20);
      yield* Ref.set(fault, DOWN);
      yield* Effect.forEach(Arr.range(1, 32), (item) => watch({ item }), { concurrency: 1 });
      yield* pass(5);
      yield* Ref.set(fault, null);
      yield* Ref.set(reads, []);
      yield* retryUnread;
      yield* pass(10);
      const first = yield* Ref.get(reads);
      assert.isAtMost(first.length, 5);
      yield* pass(1000);
      const after = yield* Ref.get(reads);
      assert.sameMembers([...after], Arr.range(1, 32));
    }),
  );

  it.effect("refreshes the open page at once after a reset, whatever was open before", () =>
    Effect.gen(function* () {
      const { seq, reads } = yield* Source;
      const { reopen } = yield* CursorSync;
      yield* Effect.scoped(
        Effect.andThen(
          Effect.forEach(Arr.range(1, 30), (item) => watch({ item }), { concurrency: 1 }),
          pass(20),
        ),
      );
      yield* watch({ item: 99 });
      yield* pass(200);
      yield* Ref.set(reads, []);
      yield* Ref.set(seq, 5);
      yield* reopen("boot:5");
      yield* Effect.repeat(Effect.yieldNow, { times: 500 });
      const after = yield* Ref.get(reads);
      assert.deepStrictEqual(after, [99]);
    }),
  );

  it.effect("spreads the retries of panels that failed together", () =>
    Effect.gen(function* () {
      const waits = yield* Effect.forEach(
        ["one", "two"],
        (seed) =>
          Effect.map(jittered(Duration.seconds(10)), Duration.toMillis).pipe(Random.withSeed(seed)),
        { concurrency: 1 },
      );
      assert.notStrictEqual(waits[0], waits[1]);
      for (const wait of waits) {
        assert.isAtLeast(wait, 8000);
        assert.isAtMost(wait, 10_000);
      }
    }),
  );
});
