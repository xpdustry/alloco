import { assert, layer } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as VolumeStartLocks from "./VolumeStartLocks.ts";

const volume = (last: string) => `vol_01hzzzzzzzzzzzzzzzzzzzzzz${last}`;
const [V1, V2, V3, V4] = [volume("1"), volume("2"), volume("3"), volume("4")];

layer(VolumeStartLocks.layer, { buildPerTest: true })("core/locks/VolumeStartLocks", (it) => {
  it.effect("serializes starts that share a volume and lets disjoint ones through", () =>
    Effect.gen(function* () {
      const locks = yield* VolumeStartLocks.VolumeStartLocks;
      const release = yield* Deferred.make<void>();
      const holding = yield* Deferred.make<void>();
      const entered = yield* Ref.make<ReadonlyArray<string>>([]);
      const enter = (name: string) => Ref.update(entered, (all) => [...all, name]);

      const first = yield* locks
        .withVolumes(
          [V2, V1],
          Effect.andThen(Deferred.succeed(holding, undefined), Deferred.await(release)),
        )
        .pipe(Effect.andThen(enter("first")), Effect.forkChild);
      yield* Deferred.await(holding);
      const second = yield* locks.withVolumes([V3, V2], enter("second")).pipe(Effect.forkChild);
      yield* locks.withVolumes([V4], enter("disjoint"));

      const whileHeld = yield* Ref.get(entered);
      const held = yield* locks.held;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);

      const after = yield* Ref.get(entered);
      const released = yield* locks.held;

      assert.deepStrictEqual(whileHeld, ["disjoint"]);
      assert.deepStrictEqual(held, [V1, V2]);
      assert.deepStrictEqual(after, ["disjoint", "first", "second"]);
      assert.deepStrictEqual(released, []);
    }),
  );

  it.effect("tells which volumes a start waits for, until it takes them", () =>
    Effect.gen(function* () {
      const locks = yield* VolumeStartLocks.VolumeStartLocks;
      const release = yield* Deferred.make<void>();
      const holding = yield* Deferred.make<void>();
      const first = yield* locks
        .withVolumes(
          [V1],
          Effect.andThen(Deferred.succeed(holding, undefined), Deferred.await(release)),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(holding);
      const second = yield* locks.withVolumes([V2, V1], Effect.void).pipe(Effect.forkChild);
      const queued = yield* locks.waiting.pipe(
        Stream.filter((volumes) => volumes.length > 0),
        Stream.runHead,
      );
      assert.deepStrictEqual(Option.getOrThrow(queued), [V1, V2]);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      const after = yield* locks.waiting.pipe(Stream.runHead);
      assert.deepStrictEqual(Option.getOrThrow(after), []);
    }),
  );

  it.effect("tries volumes without waiting: all of them, or none", () =>
    Effect.gen(function* () {
      const locks = yield* VolumeStartLocks.VolumeStartLocks;
      const holding = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const first = yield* locks
        .withVolumes(
          [V2],
          Effect.andThen(Deferred.succeed(holding, undefined), Deferred.await(release)),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(holding);
      const refused = yield* locks.tryVolumes([V1, V2], Effect.die("ran beside a start"));
      assert.isTrue(Option.isNone(refused));
      const held = yield* locks.held;
      assert.deepStrictEqual(held, [V2], "none of them stays taken");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      const during = yield* locks.tryVolumes([V2, V1], locks.held);
      assert.deepStrictEqual(Option.getOrThrow(during), [V1, V2]);
      const after = yield* locks.held;
      assert.deepStrictEqual(after, []);
    }),
  );

  it.effect("takes locks in sorted order, so opposite requests never deadlock", () =>
    Effect.gen(function* () {
      const locks = yield* VolumeStartLocks.VolumeStartLocks;
      const go = yield* Deferred.make<void>();
      const both = Effect.all(
        [
          locks.withVolumes([V1, V2], Deferred.await(go)),
          locks.withVolumes([V2, V1], Deferred.await(go)),
          Deferred.succeed(go, undefined),
        ],
        { concurrency: "unbounded", discard: true },
      );
      yield* both;
      const released = yield* locks.held;
      assert.deepStrictEqual(released, []);
    }),
  );
});
