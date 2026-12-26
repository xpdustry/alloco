import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import * as Machine from "./Machine.ts";
import { Latch, restore } from "./TestMachines.ts";

const trying: Machine.State<typeof Latch> = { _tag: "Trying", tries: 0, until: 100 };
const reasonOf = (exit: Exit.Exit<unknown>) =>
  Exit.isFailure(exit) ? String(exit.cause) : "no defect";

describe("Machine", () => {
  it.effect("moves, stays and takes the first branch that applies", () =>
    Effect.gen(function* () {
      const shut = { _tag: "Shut", by: "wind", at: 1 };
      const once = yield* Latch.plan(trying, shut);
      assert.deepStrictEqual(once, {
        _tag: "Moved",
        next: { _tag: "Trying", tries: 1, until: 100 },
        branch: 1,
        if: null,
      });
      const third = yield* Latch.plan({ ...trying, tries: 2 }, shut);
      assert.deepStrictEqual(third, {
        _tag: "Moved",
        next: { _tag: "Waiting", why: "shut by wind" },
        branch: 0,
        if: "tried three times",
      });
      const unknown = yield* Latch.plan(trying, { _tag: "Unknown", why: "timeout", at: 1 });
      assert.deepStrictEqual(unknown, {
        _tag: "Stayed",
        reason: "one look that went unanswered says nothing about the door",
        branch: 0,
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
      assert.deepStrictEqual(encoded, { _tag: "Trying", tries: 0, until: 100 });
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
      from: "Trying",
      event: "door.Unknown",
      if: null,
      kind: "stay",
      to: null,
      reason: "one look that went unanswered says nothing about the door",
    });
    assert.deepInclude(described.transitions, {
      from: "Trying",
      event: "door.Shut",
      if: "tried three times",
      kind: "move",
      to: "Waiting",
      reason: null,
    });
    assert.deepInclude(described.transitions, {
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

describe("a table that forgets something does not compile", () => {
  it("an answer of the question, Unknown, Deadline or a signal", () => {
    const on = { Opened: opened };
    Machine.define({ ...table, on: { ...on, Trying: row } });
    // @ts-expect-error Trying does not say what Unknown does
    Machine.define({ ...table, on: { ...on, Trying: noUnknown } });
    // @ts-expect-error Trying has a deadline and does not say what it does
    Machine.define({ ...table, on: { ...on, Trying: noDeadline } });
    // @ts-expect-error Trying does not say what Shut does
    Machine.define({ ...table, on: { ...on, Trying: noAnswer } });
    // @ts-expect-error Trying does not say what Knock does
    Machine.define({ ...table, on: { ...on, Trying: noSignal } });
    // @ts-expect-error Opened has no row
    Machine.define({ ...table, on: { Trying: row } });
  });

  it("a move out of a final state, or a move without the data of its state", () => {
    const leaves = { Knock: { to: "Trying", data: () => ({ until: 0 }) } } as const;
    // @ts-expect-error a final state does not move
    Machine.define({ ...table, on: { Trying: row, Opened: leaves } });
    const bare = { ...row, Shut: { to: "Trying" } } as const;
    // @ts-expect-error Trying needs its data
    Machine.define({ ...table, on: { Trying: bare, Opened: opened } });
    const wrong = { ...row, Shut: { to: "Trying", data: () => ({ until: "soon" }) } } as const;
    // @ts-expect-error until is a number
    Machine.define({ ...table, on: { Trying: wrong, Opened: opened } });
  });

  it("an answer named Unknown: every question has it already", () => {
    // @ts-expect-error Unknown cannot be declared
    Machine.question("door", { Unknown: {} });
  });
});
