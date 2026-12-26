import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import type * as Machine from "./Machine.ts";
import { restore } from "./TestMachines.ts";
import * as TestWorld from "./TestWorld.ts";

type Restore = ReturnType<typeof restore>;
type Volume = "original" | "partial" | "restored";

const LOCKED = "the operation holds the volume's lock";

/**
 * A volume, and the archive in scratch space that a crash loses. A `careless` handler takes a call
 * that did not answer for one that changed nothing. A `stubborn` one cannot fetch twice.
 */
const world =
  (handlers: "careful" | "careless" | "stubborn") =>
  ({ call }: TestWorld.Adversary<Restore>) =>
    Effect.sync((): TestWorld.World<Restore, TestWorld.Lost | string, never> => {
      let volume: Volume = "original";
      let scratch = false;
      const set = (to: Volume) => Effect.sync(() => void (volume = to));
      const fetch = Effect.suspend(() => {
        if (scratch && handlers === "stubborn") return Effect.fail("the archive is there already");
        scratch = true;
        return Effect.void;
      });
      const refused = { _tag: "Refused", mutated: false } as const;
      const extract = Effect.gen(function* () {
        if (!scratch) return refused;
        yield* call("volume.begin", set("partial"));
        yield* call("volume.finish", set("restored"));
        return { _tag: "Written" } as const;
      });
      const seen = Effect.sync(() => volume);
      return {
        initial: {},
        work: {
          Fetching: () => Effect.as(call("scratch.fetch", fetch), { _tag: "Fetched" } as const),
          Writing: () =>
            handlers === "careless" ? Effect.orElseSucceed(extract, () => refused) : extract,
          Looking: () =>
            Effect.map(call("volume.read", seen), (found) =>
              found === "restored" ? ({ _tag: "Whole" } as const) : ({ _tag: "Partial" } as const),
            ),
        },
        crashed: Effect.sync(() => void (scratch = false)),
        check: (state: Machine.State<Restore>) => {
          if (state._tag === "Untouched" && volume !== "original") return `given back ${volume}`;
          if (state._tag === "Restored" && volume !== "restored")
            return `called restored, ${volume}`;
          return undefined;
        },
      };
    });

const found = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.exit(effect), (exit) => (Exit.isFailure(exit) ? String(exit.cause) : ""));
const asking = restore(false, true);
const trusting = restore(true, false);
/** The eighth point is the write that leaves the volume partial. */
const BEGIN = 7;

describe("TestWorld", () => {
  it.effect("finds nothing wrong with a restore that asks the volume, not the attempt", () =>
    Effect.gen(function* () {
      const options = { world: world("careful"), faults: 2, exclusive: LOCKED };
      const runs = yield* TestWorld.explore(asking, options);
      assert.strictEqual(runs, 663);
    }),
  );

  it.effect("finds two drivers writing one volume when nothing keeps the second out", () =>
    Effect.gen(function* () {
      const broken = yield* found(
        TestWorld.explore(asking, { world: world("careful"), faults: 1 }),
      );
      assert.include(broken, "called restored, partial");
      assert.include(broken, "ask Writing: other-driver");
    }),
  );

  it.effect("finds the restore that takes one attempt's word for the whole operation", () =>
    Effect.gen(function* () {
      const options = { world: world("careful"), faults: 1, exclusive: LOCKED };
      const explored = yield* found(TestWorld.explore(trusting, options));
      assert.include(explored, "given back");
      const crash = [{ at: BEGIN, pick: "crash" }];
      const replayed = yield* found(TestWorld.replay(trusting, options, crash));
      assert.include(replayed, "given back partial");
      assert.include(replayed, `replay: [{ at: ${BEGIN}, pick: "crash" }]`);
      assert.include(replayed, "the process starts again");
      const lost = yield* found(TestWorld.explore(restore(true, true), options));
      assert.include(lost, "the fact touched was lost");
    }),
  );

  it.effect("finds the handler that takes a call without an answer for a no", () =>
    Effect.gen(function* () {
      const lose = [{ at: BEGIN, pick: "lose-after" }];
      const options = { faults: 1, exclusive: LOCKED };
      const careless = { ...options, world: world("careless") };
      const broken = yield* found(TestWorld.replay(trusting, careless, lose));
      assert.include(broken, "given back partial");
      yield* TestWorld.replay(trusting, { ...options, world: world("careful") }, lose);
      yield* TestWorld.explore(asking, { ...careless, faults: 2 });
    }),
  );

  it.effect("finds the handler that never gets over a lost answer", () =>
    Effect.gen(function* () {
      const options = { world: world("stubborn"), faults: 1, exclusive: LOCKED };
      const broken = yield* found(TestWorld.explore(asking, options));
      assert.include(broken, "the machine did not settle");
    }),
  );
});
