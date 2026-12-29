import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import * as Machine from "./Machine.ts";

const tried = { stay: "it is not being tried" } as const;
const open = { impossible: "nobody knocks on an open door" } as const;

/** A door that is tried until it opens, three times at most, then waits for a hard knock. */
const Latch = Machine.define({
  id: "Latch",
  initial: "Trying",
  states: {
    Trying: { data: { tries: Schema.Int }, about: "the door is being tried", waits: "the door" },
    Waiting: { data: { why: Schema.String }, about: "someone must come", waits: "a person" },
    Opened: { data: { tries: Schema.Int }, about: "the door was seen open", final: true },
  },
  signals: { Knock: { times: Schema.Int }, Open: {}, Shut: { by: Schema.String } },
  facts: { opened: (state) => state._tag === "Opened" },
  on: {
    Trying: {
      Knock: { stay: "it is being tried already" },
      Open: { to: "Opened", data: (state) => ({ tries: state.tries + 1 }) },
      Shut: [
        {
          if: "tried three times",
          when: (state) => state.tries >= 2,
          to: "Waiting",
          data: (_, event) => ({ why: `shut by ${event.by}` }),
        },
        { to: "Trying", data: (state) => ({ tries: state.tries + 1 }) },
      ],
    },
    Waiting: {
      Knock: [
        {
          if: "knocked hard",
          when: (_, event) => event.times > 2,
          to: "Trying",
          data: () => ({ tries: 1 }),
        },
        { stay: "too soft to hear" },
      ],
      Open: tried,
      Shut: tried,
    },
    Opened: { Knock: open, Open: open, Shut: open },
  },
});
const trying: Machine.State<typeof Latch> = { _tag: "Trying", tries: 0 };

const states = {
  Trying: { data: { until: Schema.Int }, about: "tried", waits: "a knock" },
  Opened: { data: {}, about: "open", final: true },
} as const;
const table = { id: "A", initial: "Trying", states, signals: { Knock: {}, Open: {} } } as const;
const stay = { stay: "nothing changes" } as const;
const row = { Knock: stay, Open: stay };
const { Open: _signal, ...noSignal } = row;

describe("Machine", () => {
  it("reports the first matching rule and only falls back when none match", () => {
    const machine = Machine.reconcile({
      id: "Gate",
      rules: [
        ["held", (count) => (count < 0 ? 0 : null)],
        ["waiting", (count) => (count < 1 ? 1 : null)],
      ],
      otherwise: ["ready", (count: number) => count],
    });
    assert.deepStrictEqual(machine.decide(-1), { rule: "held", value: 0 });
    assert.deepStrictEqual(machine.decide(0), { rule: "waiting", value: 1 });
    assert.deepStrictEqual(machine.decide(2), { rule: "ready", value: 2 });
    assert.deepStrictEqual(machine.rules, ["held", "waiting", "ready"]);
    assert.throws(
      () =>
        Machine.reconcile({
          id: "Gate",
          rules: [["ready", () => null]],
          otherwise: ["ready", () => 1],
        }),
      /Duplicate rule/,
    );
  });

  it("moves, stays and takes the first branch that applies", () => {
    const shut = { _tag: "Shut", by: "wind" } as const;
    assert.deepStrictEqual(Latch.decide(trying, shut), {
      _tag: "Moved",
      next: { _tag: "Trying", tries: 1 },
      branch: "Trying/Shut/1",
    });
    const waiting = { _tag: "Waiting", why: "shut by wind" } as const;
    assert.deepStrictEqual(Latch.decide({ ...trying, tries: 2 }, shut), {
      _tag: "Moved",
      next: waiting,
      branch: "Trying/Shut/0",
    });
    const knock = { _tag: "Knock", times: 1 } as const;
    assert.deepStrictEqual(Latch.decide(waiting, knock), {
      _tag: "Stayed",
      reason: "too soft to hear",
      branch: "Waiting/Knock/1",
    });
    assert.strictEqual(Latch.transition(waiting, knock), waiting, "the same state on a stay");
    assert.deepStrictEqual(Latch.transition(waiting, { ...knock, times: 3 }), {
      _tag: "Trying",
      tries: 1,
    });
  });

  it("rejects invalid data, impossible events and lost facts", () => {
    assert.throws(
      () => Latch.decide({ ...trying, tries: 0.5 }, { _tag: "Open" }),
      /builds data that state refuses/,
    );
    const knock = { _tag: "Knock", times: 1 } as const;
    assert.throws(() => Latch.decide({ _tag: "Opened", tries: 1 }, knock), /nobody knocks/);
    assert.throws(() => Latch.transition({ _tag: "Opened", tries: 1 }, knock), /nobody knocks/);
    // @ts-expect-error -- the latch has no bell.
    assert.throws(() => Latch.decide(trying, { _tag: "Ring" }), /no cell for this event/);
    const Forgetful = Machine.define({
      ...table,
      facts: { tried: (state) => state._tag === "Trying" },
      on: { Trying: { ...row, Open: { to: "Opened" } }, Opened: row },
    });
    assert.throws(
      () => Forgetful.decide({ _tag: "Trying", until: 0 }, { _tag: "Open" }),
      /loses the fact tried/,
    );
  });
});

it("a table that forgets something does not compile", () => {
  const on = { Trying: row, Opened: row };
  const two = { ...states, Trying: { ...states.Trying, final: true } } as const;
  const maybe = { if: "maybe", when: () => false, ...stay } as const;
  const until = { until: "soon" } as const;
  const moves = { ...row, Knock: { to: "Trying", data: () => ({ until: 0 }) } } as const;
  const refused = [
    // @ts-expect-error -- Knock needs its count.
    () => Latch.transition(trying, { _tag: "Knock" }),
    // @ts-expect-error -- the latch has no clock.
    () => Latch.decide(trying, { _tag: "Knock", times: 1, at: 0 }),
    // @ts-expect-error -- Trying does not say what Open does.
    () => Machine.define({ ...table, on: { ...on, Trying: noSignal } }),
    // @ts-expect-error -- Opened has no row.
    () => Machine.define({ ...table, on: { Trying: row } }),
    // @ts-expect-error -- a final state does not move.
    () => Machine.define({ ...table, on: { ...on, Opened: moves } }),
    // @ts-expect-error -- Trying needs its data.
    () => Machine.define({ ...table, on: { ...on, Trying: { ...row, Open: { to: "Trying" } } } }),
    () =>
      Machine.define({
        ...table,
        // @ts-expect-error -- until is a number.
        on: { ...on, Trying: { ...row, Open: { to: "Trying", data: () => until } } },
      }),
    // @ts-expect-error -- Ajar is not a state.
    () => Machine.define({ ...table, on: { ...on, Trying: { ...row, Open: { to: "Ajar" } } } }),
    // @ts-expect-error -- the last branch has no guard.
    () => Machine.define({ ...table, on: { ...on, Trying: { ...row, Knock: [maybe, maybe] } } }),
    // @ts-expect-error -- a state waits or is final, not both.
    () => Machine.define({ ...table, states: two, on }),
  ];
  assert.lengthOf(refused, 10);
});
