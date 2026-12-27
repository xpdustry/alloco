import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import * as Machine from "./Machine.ts";
import { Latch, restore } from "./TestMachines.ts";

const trying: Machine.State<typeof Latch> = { _tag: "Trying", tries: 0, until: 100 };
const reasonOf = (exit: Exit.Exit<unknown>) =>
  Exit.isFailure(exit) ? String(exit.cause) : "no defect";

describe("Machine", () => {
  it("applies in-memory signals with the same guards and defects", () => {
    const knock = { _tag: "Knock", times: 1, at: 1 } as const;
    const waiting = { _tag: "Waiting", why: "shut" } as const;
    assert.strictEqual(Latch.transition(waiting, knock), waiting);
    assert.deepStrictEqual(Latch.transition(waiting, { ...knock, times: 3 }), {
      _tag: "Trying",
      tries: 1,
      until: 11,
    });
    assert.throws(() => Latch.transition({ _tag: "Opened", tries: 1 }, knock), /nobody knocks/);
  });

  it.effect("moves, stays and takes the first branch that applies", () =>
    Effect.gen(function* () {
      const shut = { _tag: "Shut", by: "wind", at: 1 };
      const once = yield* Latch.plan(trying, shut);
      assert.deepStrictEqual(once, {
        _tag: "Moved",
        next: { _tag: "Trying", tries: 1, until: 100 },
        branch: "Trying/door.Shut/1",
      });
      const third = yield* Latch.plan({ ...trying, tries: 2 }, shut);
      assert.deepStrictEqual(third, {
        _tag: "Moved",
        next: { _tag: "Waiting", why: "shut by wind" },
        branch: "Trying/door.Shut/0",
      });
      const unknown = yield* Latch.plan(trying, { _tag: "Unknown", why: "timeout", at: 1 });
      assert.deepStrictEqual(unknown, {
        _tag: "Stayed",
        reason: "one look that went unanswered says nothing about the door",
        branch: "Trying/door.Unknown/0",
      });
    }),
  );

  it.effect("gives a move what storage would: only the fields of the state it enters", () =>
    Effect.gen(function* () {
      const late = yield* Latch.plan(trying, { _tag: "Deadline", at: 200 });
      assert.deepStrictEqual(late._tag === "Moved" && late.next, {
        _tag: "Waiting",
        why: "nobody answered in time",
      });
      const half = yield* Effect.exit(
        Latch.plan({ ...trying, tries: 0.5 }, { _tag: "Open", at: 1 }),
      );
      assert.include(reasonOf(half), "the move to Opened builds data that state refuses");
      assert.include(reasonOf(half), "tries");
    }),
  );

  it.effect("dies on an impossible event, an unknown one and a lost fact", () =>
    Effect.gen(function* () {
      const knock = { _tag: "Knock", times: 1, at: 1 };
      const knocked = yield* Effect.exit(Latch.plan({ _tag: "Opened", tries: 1 }, knock));
      assert.include(reasonOf(knocked), "nobody knocks on an open door");
      const stray = yield* Effect.exit(
        Latch.plan({ _tag: "Waiting", why: "shut" }, { _tag: "Open", at: 1 }),
      );
      assert.include(reasonOf(stray), "no cell for this event");
      const refused = { _tag: "Refused", mutated: false, at: 1 };
      const lost = yield* Effect.exit(restore(true, true).plan({ _tag: "Writing" }, refused));
      assert.include(reasonOf(lost), "the move to Untouched loses the fact touched");
    }),
  );

  it.effect("stores a state as plain JSON, and refuses one that is none of its own", () =>
    Effect.gen(function* () {
      const encoded = yield* Latch.encode(trying);
      assert.deepStrictEqual(encoded, { format: 1, _tag: "Trying", tries: 0, until: 100 });
      const decoded = yield* Latch.decode(encoded);
      assert.deepStrictEqual(decoded, trying);
      const other = yield* Effect.exit(Latch.decode({ _tag: "Ajar" }));
      assert.isTrue(Exit.isFailure(other));
    }),
  );

  it("describes itself as data", () => {
    const described = Machine.describe(Latch);
    assert.deepStrictEqual(described.questions, [
      { name: "door", answers: ["Open", "Shut", "Unknown"] },
    ]);
    assert.deepStrictEqual(
      described.states.map(({ name, kind, asks, waits, until }) => [
        name,
        kind,
        asks,
        waits,
        until,
      ]),
      [
        ["Trying", "asks", "door", null, "until"],
        ["Waiting", "waits", null, "a person", null],
        ["Opened", "final", null, null, null],
      ],
    );
    assert.deepInclude(described.transitions, {
      id: "Trying/door.Unknown/0",
      from: "Trying",
      event: "door.Unknown",
      if: null,
      kind: "stay",
      to: null,
      reason: "one look that went unanswered says nothing about the door",
    });
    assert.deepInclude(described.transitions, {
      id: "Trying/door.Shut/0",
      from: "Trying",
      event: "door.Shut",
      if: "tried three times",
      kind: "move",
      to: "Waiting",
      reason: null,
    });
    assert.deepInclude(described.transitions, {
      id: "Opened/Knock/0",
      from: "Opened",
      event: "Knock",
      if: null,
      kind: "impossible",
      to: null,
      reason: "nobody knocks on an open door",
    });
  });
});

const door = Machine.question("door", { Open: {}, Shut: {} });
const states = {
  Trying: { data: { until: Machine.at }, about: "tried", asks: door, until: "until" },
  Opened: { data: {}, about: "open", final: true },
} as const;
const table = { id: "A", initial: "Trying", states, signals: { Knock: {} } } as const;
const stay = { stay: "nothing changes" } as const;
const row = { Knock: stay, Open: stay, Shut: stay, Unknown: stay, Deadline: stay };
const opened = { Knock: stay };
const { Unknown: _unknown, ...noUnknown } = row;
const { Deadline: _deadline, ...noDeadline } = row;
const { Shut: _answer, ...noAnswer } = row;
const { Knock: _signal, ...noSignal } = row;

/** What the types refuse is refused again when the table is defined, for one that got past them. */
const refused = (define: () => unknown, why: string) => {
  assert.throws(define, `The table of A is wrong. ${why}`);
};

describe("a table that forgets something does not compile", () => {
  it("reserves the event time for the driver", () => {
    const signals = { Knock: { at: Schema.Int } };
    // @ts-expect-error The driver supplies the signal time.
    const build = () => Machine.define({ ...table, signals, on: { Trying: row, Opened: opened } });
    refused(build, "Knock cannot declare at because the driver supplies it.");
  });

  it("an answer of the question, Unknown, Deadline or a signal", () => {
    const on = { Opened: opened };
    Machine.define({ ...table, on: { ...on, Trying: row } });
    // @ts-expect-error Trying does not say what Unknown does
    const unknown = () => Machine.define({ ...table, on: { ...on, Trying: noUnknown } });
    refused(unknown, "Trying on Unknown has no cell.");
    // @ts-expect-error Trying has a deadline and does not say what it does
    const deadline = () => Machine.define({ ...table, on: { ...on, Trying: noDeadline } });
    refused(deadline, "Trying on Deadline has no cell.");
    // @ts-expect-error Trying does not say what Shut does
    const answer = () => Machine.define({ ...table, on: { ...on, Trying: noAnswer } });
    refused(answer, "Trying on Shut has no cell.");
    // @ts-expect-error Trying does not say what Knock does
    const signal = () => Machine.define({ ...table, on: { ...on, Trying: noSignal } });
    refused(signal, "Trying on Knock has no cell.");
    // @ts-expect-error Opened has no row
    const state = () => Machine.define({ ...table, on: { Trying: row } });
    refused(state, "Opened on Knock has no cell.");
  });

  it("a move out of a final state, or a move without the data of its state", () => {
    const leaves = { Knock: { to: "Trying", data: () => ({ until: 0 }) } } as const;
    // @ts-expect-error a final state does not move
    const final = () => Machine.define({ ...table, on: { Trying: row, Opened: leaves } });
    refused(final, "Opened on Knock moves out of a final state.");
    const bare = { ...row, Shut: { to: "Trying" } } as const;
    const wrong = { ...row, Shut: { to: "Trying", data: () => ({ until: "soon" }) } } as const;
    const typed = () => {
      // @ts-expect-error Trying needs its data
      Machine.define({ ...table, on: { Trying: bare, Opened: opened } });
      // @ts-expect-error until is a number
      Machine.define({ ...table, on: { Trying: wrong, Opened: opened } });
    };
    assert.isFunction(typed);
  });

  it("no answer taken for a verdict, or a last branch that may not apply", () => {
    const verdict = { ...row, Unknown: { to: "Opened" } } as const;
    // @ts-expect-error Unknown does not move to a final state
    const settled = () => Machine.define({ ...table, on: { Trying: verdict, Opened: opened } });
    refused(
      settled,
      "Trying on Unknown takes no answer for a verdict: it moves to the final Opened.",
    );
    const astray = { ...row, Shut: { to: "Ajar" } } as const;
    // @ts-expect-error Ajar is not a state
    const nowhere = () => Machine.define({ ...table, on: { Trying: astray, Opened: opened } });
    refused(nowhere, "Trying on Shut moves to Ajar.");
    const maybe = { if: "maybe", when: () => false, ...stay } as const;
    const open = { ...row, Knock: [maybe, maybe] } as const;
    // @ts-expect-error the last branch has no guard
    const guarded = () => Machine.define({ ...table, on: { Trying: open, Opened: opened } });
    refused(guarded, "Trying on Knock needs guards on all but its last branch.");
  });

  it("a state of two kinds, or a deadline in a field that holds no time", () => {
    const on = { Trying: row, Opened: opened };
    const both = { ...states, Trying: { ...states.Trying, waits: "a person" } } as const;
    // @ts-expect-error a state asks or waits, not both
    const kinds = () => Machine.define({ ...table, states: both, on });
    refused(kinds, "Trying asks, waits or is final: exactly one of them.");
    const typo = { ...states, Trying: { ...states.Trying, until: "untill" } } as const;
    // @ts-expect-error untill is not a field of Trying
    const missing = () => Machine.define({ ...table, states: typo, on });
    refused(missing, "Trying has no field untill for its deadline.");
    const text = { data: { until: Schema.String }, about: "tried", asks: door, until: "until" };
    const typed = () => {
      // @ts-expect-error until holds a text, not a time
      Machine.define({ ...table, states: { ...states, Trying: text }, on });
    };
    assert.isFunction(typed);
  });

  it("a name taken twice: by a signal and an answer, or from the driver", () => {
    const on = { Trying: { ...row, Unknown: stay }, Opened: { ...opened, Open: stay } };
    // @ts-expect-error Open is an answer of the question Trying asks
    const twice = () => Machine.define({ ...table, signals: { Knock: {}, Open: {} }, on });
    refused(twice, "Trying has Open as a signal and as an answer.");
    const named = { Trying: row, Opened: { ...opened, Unknown: stay } };
    const taken = { Knock: {}, Unknown: {} };
    // @ts-expect-error Unknown is what the driver gives
    const driver = () => Machine.define({ ...table, signals: taken, on: named });
    refused(driver, "Unknown is a name of the driver.");
    // @ts-expect-error Unknown cannot be declared
    Machine.question("door", { Unknown: {} });
    // @ts-expect-error Deadline cannot be declared
    Machine.question("door", { Deadline: {} });
  });
});

describe("the format of a stored state", () => {
  const Box = (version: number, upgrades?: Machine.Untyped["table"]["upgrades"]) =>
    Machine.define({
      id: "Box",
      version,
      ...(upgrades === undefined ? {} : { upgrades }),
      initial: "Open",
      signals: {},
      states: { Open: { about: "it is open", final: true, data: { size: Schema.Int } } },
      on: { Open: {} },
    });
  const old = { format: 1, _tag: "Open", width: 4 };

  it("rejects versions that cannot round-trip through storage", () => {
    for (const version of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => Box(version), "version must be a positive safe integer");
    }
  });

  it.effect("is stored with it, and takes every step from an older one", () =>
    Effect.gen(function* () {
      const box = Box(3, {
        1: ({ width, ...state }) => ({ ...state, length: width }),
        2: ({ length, ...state }) => ({ ...state, size: length }),
      });
      const state = yield* Machine.decode(box, old);
      assert.deepStrictEqual(state, { _tag: "Open", size: 4 });
      const stored = yield* box.encode(state);
      assert.deepStrictEqual(stored, { format: 3, _tag: "Open", size: 4 });
    }),
  );

  it.effect("is refused when it is newer, has no step, or is not there", () =>
    Effect.gen(function* () {
      const says = [
        [Box(1), { ...old, format: 2 }, "has format 2, of a later release"],
        [Box(3, { 2: (state) => state }), old, "format 1, which this release cannot bring to 3"],
        [Box(1), { _tag: "Open", size: 4 }, "does not say which format"],
      ] as const;
      for (const [box, stored, why] of says) {
        assert.isFalse(box.reads(stored));
        const refused = yield* Effect.flip(box.decode(stored));
        assert.instanceOf(refused, Machine.OtherFormat);
        assert.include(refused.message, why);
      }
    }),
  );
});

it("rejects incomplete or unsafe sequence modes at construction", () => {
  const options = {
    done: () => false,
    active: () => false,
    needsCleanup: () => false,
  };
  const modes = { Trying: "run", Waiting: "unwind", Opened: "wait" } as const;
  const erased: Machine.Untyped = Latch;
  assert.throws(() => {
    // @ts-expect-error Erasing the states loses the required modes.
    Machine.sequence(erased, { ...options, modes: {} });
  }, "Invalid sequence mode");
  assert.throws(() => {
    // @ts-expect-error A terminal state cannot launch steps.
    Machine.sequence(Latch, { ...options, modes: { ...modes, Opened: "run" } });
  }, "Invalid sequence mode");
  const extra = { ...modes, Missing: "wait" };
  assert.throws(() => Machine.sequence(Latch, { ...options, modes: extra }), "Unknown state");
});
