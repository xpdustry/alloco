import * as TestPlanner from "@alloco/core/machines/TestPlanner.ts";
import * as TestWorld from "@alloco/core/machines/TestWorld.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { explore, initial, sound, world } from "./TestUpdaterMachine.ts";
import { Updater } from "./UpdaterMachine.ts";

const found = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.exit(effect), (exit) => (Exit.isFailure(exit) ? String(exit.cause) : ""));

describe("UpdaterMachine", () => {
  it.effect("takes every branch of its table, and loses no fact", () =>
    Effect.gen(function* () {
      const checked = yield* TestPlanner.check(Updater, { initial });
      assert.deepStrictEqual(checked.problems, []);
      assert.strictEqual(checked.branches, 37);
    }),
  );

  it.effect("ends done or rolled back whatever one thing goes wrong", () =>
    Effect.gen(function* () {
      const good = yield* explore(sound, 1);
      const bad = yield* explore({ ...sound, good: false }, 1);
      assert.deepStrictEqual([good, bad], [94, 150]);
    }),
  );

  it.effect("finds a node that acts on a state a power cut can take back", () =>
    Effect.gen(function* () {
      const broken = yield* found(explore({ ...sound, reader: "visible" }, 2));
      assert.include(broken, "a rollback takes back changes the node accepted");
      assert.include(broken, "the new version learns the update is done");
      assert.include(broken, "power-cut");
    }),
  );

  it.effect("finds the failed version opening the store once the rollback has ended", () =>
    Effect.gen(function* () {
      const broken = yield* found(explore({ ...sound, good: false, guard: "finished" }, 2));
      assert.include(broken, "the engine starts the new version again");
      assert.include(broken, "changed store");
    }),
  );

  it.effect("holds without the lock too: a second updater changes nothing", () =>
    Effect.gen(function* () {
      const runs = yield* TestWorld.explore(Updater, { world: world(sound), faults: 1 });
      assert.strictEqual(runs, 98);
    }),
  );
});
