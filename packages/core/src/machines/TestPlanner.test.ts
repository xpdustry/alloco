import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Machine from "./Machine.ts";
import { Latch, restore } from "./TestMachines.ts";
import * as TestPlanner from "./TestPlanner.ts";

const ping = Machine.question("ping", { Pong: {} });

/** `Echoing` is never reached, one branch is never taken, and no state leads anywhere. */
const Odd = Machine.define({
  id: "Odd",
  initial: "Pinging",
  states: {
    Pinging: { data: { n: Machine.at }, about: "asks forever", asks: ping },
    Echoing: { data: {}, about: "asks forever too", asks: ping },
    Lonely: { data: {}, about: "nothing moves here", final: true },
  },
  signals: {},
  on: {
    Pinging: {
      Pong: [
        { if: "never", when: () => false, to: "Echoing" },
        { to: "Pinging", data: () => ({ n: 0 }) },
      ],
      Unknown: { stay: "it asks again" },
    },
    Echoing: { Pong: { to: "Pinging", data: () => ({ n: 0 }) }, Unknown: { stay: "again" } },
    Lonely: {},
  },
});

describe("TestPlanner", () => {
  it.effect("takes every branch of a sound table", () =>
    Effect.gen(function* () {
      const sound = yield* TestPlanner.check(restore(false, true));
      assert.deepStrictEqual(sound, { problems: [], states: 6, branches: 13 });
    }),
  );

  it.effect("names a branch that needs a value it did not draw, until it is given one", () =>
    Effect.gen(function* () {
      const drawn = yield* TestPlanner.check(Latch);
      assert.include(
        drawn.problems.join("\n"),
        'never took the "Knock" transition from "Waiting" to "Trying"',
      );
      const given = yield* TestPlanner.check(Latch, {
        events: [{ _tag: "Knock", times: 3, at: 0 }],
      });
      assert.deepStrictEqual(given.problems, []);
    }),
  );

  it.effect("names the move that loses a fact", () =>
    Effect.gen(function* () {
      const refused = [{ _tag: "write.Refused", mutated: false, at: 0 }];
      const { problems } = yield* TestPlanner.check(restore(true, true), { events: refused });
      assert.include(problems[0], "Restore in Writing got the move to Untouched");
      assert.include(problems[0], "the fact touched was lost");
      assert.include(problems[0], "after fetch.Fetched, write.Refused");
    }),
  );

  it.effect(
    "names a branch no event takes, a state nothing reaches and a state without a way out",
    () =>
      Effect.gen(function* () {
        const { problems } = yield* TestPlanner.check(Odd, { initial: { n: 0 } });
        const all = problems.join("\n");
        assert.include(all, 'never took the "ping.Pong" transition from "Pinging" to "Echoing"');
        assert.include(all, "topology.noPathFromInitial");
        assert.include(all, "Pinging never reaches a final or a waiting state");
        assert.include(all, "Echoing never reaches a final or a waiting state");
      }),
  );
});
