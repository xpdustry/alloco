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
      const { holds, ...sound } = yield* TestPlanner.check(restore(false, true));
      assert.deepStrictEqual(sound, { problems: [], states: 6, branches: 15 });
      assert.deepStrictEqual(holds, {
        Fetching: [],
        Writing: ["touched"],
        Looking: ["touched"],
        Broken: ["touched"],
        Untouched: [],
        Restored: ["touched"],
      });
    }),
  );

  it.effect("names a branch that needs a value it did not draw, until it is given one", () =>
    Effect.gen(function* () {
      const drawn = yield* TestPlanner.check(Latch);
      assert.deepStrictEqual(drawn.problems, [
        "Waiting never took Knock to Trying, if knocked hard",
      ]);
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
      assert.deepStrictEqual(problems, [
        "Restore in Writing got Refused: the move to Untouched loses the fact touched, after fetch.Fetched, write.Refused",
        "Writing never took write.Refused to Untouched, if the attempt changed nothing",
      ]);
    }),
  );

  it.effect(
    "names a branch no event takes, a state nothing reaches and a state without a way out",
    () =>
      Effect.gen(function* () {
        const { problems } = yield* TestPlanner.check(Odd, { initial: { n: 0 } });
        assert.deepStrictEqual(problems, [
          "Echoing is never reached",
          "Lonely is never reached",
          "Pinging never took ping.Pong to Echoing, if never",
          "Pinging never reaches a final or a waiting state",
          "Echoing never reaches a final or a waiting state",
        ]);
      }),
  );
});
