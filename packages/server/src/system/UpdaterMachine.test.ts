import * as TestPlanner from "@alloco/core/machines/TestPlanner.ts";
import * as TestWorld from "@alloco/core/machines/TestWorld.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { events, explore, initial, type Knobs, sound, world } from "./TestUpdaterMachine.ts";
import { Updater } from "./UpdaterMachine.ts";

const found = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.exit(effect), (exit) => (Exit.isFailure(exit) ? String(exit.cause) : ""));

describe("UpdaterMachine", () => {
  it.effect("takes every branch of its table, and loses no fact", () =>
    Effect.gen(function* () {
      const checked = yield* TestPlanner.check(Updater, { initial, events });
      assert.deepStrictEqual(checked.problems, []);
      assert.strictEqual(checked.branches, 51);
    }),
  );

  it.effect("ends done or rolled back whatever one thing goes wrong", () =>
    Effect.gen(function* () {
      const good = yield* explore(sound, 1);
      const bad = yield* explore({ ...sound, good: false }, 1);
      assert.deepStrictEqual([good, bad], [190, 185]);
    }),
  );

  it.effect("accepts the new version only after it stayed ready for the settle period", () =>
    Effect.gen(function* () {
      const options = { world: world(sound), faults: 0, exclusive: "a lock" };
      yield* TestWorld.replay(Updater, options, []);
      const took = yield* Clock.currentTimeMillis;
      assert.isAtLeast(took, initial.settleSeconds * 1000);
    }),
  );

  it.effect("holds for a node that reads a state a power cut can take back", () =>
    Effect.gen(function* () {
      const runs = yield* explore({ ...sound, reader: "visible" }, 1);
      assert.strictEqual(runs, 190);
    }),
  );

  it.effect("finds the node that takes changes before the copies are gone", () =>
    Effect.gen(function* () {
      const broken = yield* found(explore({ ...sound, changes: "accepted" }, 1));
      assert.include(broken, "the node took changes while a copy could still replace them");
    }),
  );

  it.effect("finds the failed version opening the store once the rollback has ended", () =>
    Effect.gen(function* () {
      const failing = { ...sound, good: false };
      const options = (knobs: Knobs) => ({ world: world(knobs), faults: 2, exclusive: "a lock" });
      // After the rollback has ended, the previous node dies and the engine starts the other one.
      const quiet = yield* TestWorld.replay(Updater, options(failing), []);
      const afterwards = [
        { at: quiet.length - 1, pick: "the node that runs dies" },
        { at: quiet.length, pick: "the engine starts the new version again" },
      ];
      yield* TestWorld.replay(Updater, options(failing), afterwards);
      const careless = options({ ...failing, guard: "finished" });
      const broken = yield* found(TestWorld.replay(Updater, careless, afterwards));
      assert.include(broken, "rolled back onto a changed store");
    }),
  );

  it.effect("holds without the lock too: a second updater changes nothing", () =>
    Effect.gen(function* () {
      const runs = yield* TestWorld.explore(Updater, { world: world(sound), faults: 1 });
      assert.strictEqual(runs, 204);
    }),
  );
});
