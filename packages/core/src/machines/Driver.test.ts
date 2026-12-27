import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as Driver from "./Driver.ts";
import * as Machine from "./Machine.ts";
import { Latch } from "./TestMachines.ts";

type Answer = { readonly _tag: "Open" } | { readonly _tag: "Shut"; readonly by: string };

const ID = "front";

/** Counts what it is sent. One `Crash` must count once. */
const Counter = Machine.define({
  id: "Counter",
  initial: "Active",
  signals: { Crash: {}, Ping: {} },
  states: { Active: { about: "it runs", waits: "a signal", data: { n: Schema.Int } } },
  on: {
    Active: {
      Crash: { to: "Active", data: (state) => ({ n: state.n + 1 }) },
      Ping: { to: "Active", data: (state) => state },
    },
  },
});

const waitHere = { stay: "not yet" } as const;

const poll = Machine.question("poll", { Seen: {} }, { again: "1 minute" });

/** A start and a stop that ask the same question. */
const Starter = Machine.define({
  id: "Starter",
  initial: "Starting",
  signals: { Stop: {} },
  states: {
    Starting: { about: "it starts", data: {}, asks: poll },
    Stopping: { about: "it stops", data: {}, asks: poll },
    Done: { about: "it has stopped", data: {}, final: true },
  },
  on: {
    Starting: { Stop: { to: "Stopping" }, Seen: waitHere, Unknown: waitHere },
    Stopping: { Stop: waitHere, Seen: { to: "Done" }, Unknown: waitHere },
    Done: { Stop: waitHere },
  },
});

type Failing = "read" | "apply" | "landed" | "lost";

/**
 * A store in memory. `fail` names how the next calls go wrong: `read` and `apply` do nothing and
 * do not answer, `landed` writes and fails its sync, `lost` writes for good and loses the answer.
 */
const memory = () => {
  const rows = new Map<string, Driver.Stored>();
  const unsynced = new Set<string>();
  const fail: Array<Failing> = [];
  /** What another writer stores in place of the next write, which then does not answer. */
  const steal: Array<Driver.Stored> = [];
  /** What runs once the next write is stored, before it answers. */
  const after: Array<Effect.Effect<unknown, Driver.Stopped>> = [];
  /** What runs once the next read has seen the record, before it answers. */
  const seen: Array<Effect.Effect<unknown, Driver.Stopped>> = [];
  /** What every proposal that was applied said had made it. */
  const causes: Array<string> = [];
  const next = (call: "read" | "apply") => {
    const at = fail.findIndex((each) => (each === "read") === (call === "read"));
    return at === -1 ? undefined : fail.splice(at, 1)[0];
  };
  const write = (id: string, expected: string | null, row: Driver.Stored, cause?: string) =>
    Effect.suspend(() => {
      const stolen = steal.shift();
      if (stolen !== undefined) {
        rows.set(id, stolen);
        return Effect.fail("the answer was lost");
      }
      const failing = next("apply");
      if (failing === "apply") return Effect.fail("the disk does not answer");
      if ((rows.get(id)?.write ?? null) !== expected) return Effect.succeed(false);
      rows.set(id, row);
      if (cause !== undefined) causes.push(cause);
      if (failing === "landed") {
        unsynced.add(id);
        return Effect.fail("the sync failed");
      }
      unsynced.delete(id);
      return Effect.ignore(after.shift() ?? Effect.void).pipe(
        Effect.andThen(
          failing === "lost" ? Effect.fail("the answer was lost") : Effect.succeed(true),
        ),
      );
    });
  const store = Driver.store({
    read: (id) =>
      Effect.suspend(() => {
        if (next("read") !== undefined) return Effect.fail("the disk does not answer");
        const found = Option.map(Option.fromNullishOr(rows.get(id)), (row) => ({
          ...row,
          durable: !unsynced.has(id),
        }));
        return Effect.as(Effect.ignore(seen.shift() ?? Effect.void), found);
      }),
    apply: ({ id, expected, next: row, cause }) => write(id, expected, row, cause._tag),
    confirm: (id, record) => write(id, record.write, record),
  });
  const row = (id = ID) => {
    const found = rows.get(id);
    assert.isDefined(found);
    return found;
  };
  return { rows, row, fail, steal, after, seen, causes, unsynced, store };
};

type Disk = ReturnType<typeof memory>;

const latch = Effect.fnUntraced(function* (
  answer: (ticket: Driver.Ticket) => Effect.Effect<Answer, string>,
  holder = 1,
  disk: Disk = memory(),
) {
  const tickets: Array<Driver.Ticket> = [];
  const driver = yield* Driver.make(Latch, {
    store: disk.store,
    holder,
    work: {
      Trying: (_, ticket) => {
        tickets.push(ticket);
        return answer(ticket);
      },
    },
  });
  return { disk, tickets, driver };
});

const counter = Effect.fnUntraced(function* (disk: Disk = memory()) {
  const driver = yield* Driver.make(Counter, { store: disk.store, holder: 1, work: {} });
  return { disk, driver };
});

const open = () => Effect.succeed<Answer>({ _tag: "Open" });
const shut = () => Effect.succeed<Answer>({ _tag: "Shut", by: "the wind" });
const first = { tries: 0, until: 3_600_000 };
const trying: Machine.State<typeof Latch> = { _tag: "Trying", ...first };
const opened: Machine.State<typeof Latch> = { _tag: "Opened", tries: 1 };
/** A record another writer stored. */
const foreign = (revision: number, state: Machine.Tagged, holder = 1): Driver.Stored => ({
  revision,
  write: `someone.${revision}`,
  holder,
  owner: "someone",
  moves: revision,
  state: { format: 1, ...state },
});

const stoppedBy = <A, R>(effect: Effect.Effect<A, Driver.Stopped, R>) =>
  Effect.map(Effect.exit(effect), (exit) =>
    Exit.isFailure(exit)
      ? Option.getOrUndefined(Option.map(Cause.findErrorOption(exit.cause), ({ reason }) => reason))
      : undefined,
  );

/** Asserts that `effect` stops for `reason`. */
const stops = <A, R>(effect: Effect.Effect<A, Driver.Stopped, R>, reason: string) =>
  Effect.map(stoppedBy(effect), (found) => assert.strictEqual(found, reason));

const rested = TestClock.adjust("1 second");

describe("Driver", () => {
  it.effect("starts once, and moves on an answer with the ticket it asked under", () =>
    Effect.gen(function* () {
      const { driver, disk, tickets } = yield* latch(open);
      yield* driver.start(ID, first);
      const again = yield* driver.start(ID, { tries: 9, until: 1 });
      assert.deepStrictEqual(again, trying);
      const moved = yield* driver.step(ID);
      assert.deepStrictEqual(moved, {
        _tag: "Moved",
        from: trying,
        state: opened,
        event: "Open",
        branch: "Trying/door.Open/0",
      });
      assert.deepStrictEqual(tickets, [
        { machine: "Latch", id: ID, act: 0, holder: 1, revision: 0 },
      ]);
      const { revision, holder, moves, state } = disk.row();
      assert.deepStrictEqual(
        { revision, holder, moves, state },
        { revision: 1, holder: 1, moves: 1, state: { format: 1, ...opened } },
      );
      const ended = yield* driver.step(ID);
      assert.strictEqual(ended._tag, "Final");
    }),
  );

  it.effect("stores a record of an older format in this one before it asks for it", () =>
    Effect.gen(function* () {
      const Newer = Machine.define({
        id: "Newer",
        version: 2,
        upgrades: { 1: (state) => ({ ...state, tries: 7 }) },
        initial: "Trying",
        signals: {},
        states: {
          Trying: {
            about: "the door may be shut",
            asks: Machine.question("door", { Open: {} }),
            data: { tries: Schema.Int },
          },
          Opened: { about: "the door is open", final: true, data: {} },
        },
        on: { Trying: { Open: { to: "Opened" }, Unknown: { stay: "again" } }, Opened: {} },
      });
      const disk = memory();
      disk.rows.set(ID, foreign(0, { _tag: "Trying", tries: 0 }));
      const asked: Array<unknown> = [];
      const driver = yield* Driver.make(Newer, {
        store: disk.store,
        holder: 1,
        work: {
          Trying: () =>
            Effect.sync(() => {
              asked.push(disk.row().state);
              return { _tag: "Open" } as const;
            }),
        },
      });
      yield* driver.step(ID);
      assert.deepStrictEqual(asked, [{ format: 2, _tag: "Trying", tries: 7 }]);
    }),
  );

  it.effect("stops at a record of a later format, and leaves it as it is", () =>
    Effect.gen(function* () {
      const { driver, disk, tickets } = yield* latch(open);
      const later = foreign(3, { format: 2, _tag: "Unheard" });
      disk.rows.set(ID, later);
      yield* stops(driver.step(ID), "format");
      yield* stops(
        driver.start(ID, first, () => true),
        "format",
      );
      assert.deepStrictEqual([disk.row(), tickets], [later, []]);
    }),
  );

  it.effect("starts again over a record whose machine has ended, when the start says so", () =>
    Effect.gen(function* () {
      const { driver, disk, tickets } = yield* latch(open);
      yield* driver.start(ID, first);
      const under = yield* driver.start(ID, { tries: 5, until: 9 }, () => true);
      assert.deepStrictEqual(under, trying);
      yield* driver.step(ID);
      const kept = yield* driver.start(ID, first, () => false);
      assert.deepStrictEqual(kept, opened);
      const again = yield* driver.start(ID, { tries: 5, until: 3_600_000 }, (ended) => {
        assert.deepStrictEqual(ended, opened);
        return true;
      });
      assert.deepStrictEqual(again, { _tag: "Trying", tries: 5, until: 3_600_000 });
      yield* driver.step(ID);
      // The second run of the record does not ask under the names of the first.
      assert.deepStrictEqual(
        tickets.map(({ act, revision }) => [act, revision]),
        [
          [0, 0],
          [2, 2],
        ],
      );
      assert.deepStrictEqual(disk.causes, ["Started", "Moved", "Started", "Moved"]);
    }),
  );

  it.effect(
    "takes a failure, a defect, a throw and no answer in time for Unknown, never for an answer",
    () =>
      Effect.gen(function* () {
        const asks: Array<() => Effect.Effect<Answer, string>> = [
          () => Effect.fail("connection refused"),
          () => Effect.die("a bug in the handler"),
          () => {
            throw new Error("thrown before any effect");
          },
          () => Effect.interrupt,
          () => Effect.never,
        ];
        const { driver, disk } = yield* latch(() => (asks.shift() ?? open)());
        yield* driver.start(ID, first);
        for (const _ of [0, 1, 2, 3]) {
          const stayed = yield* driver.step(ID);
          assert.deepStrictEqual(
            [stayed._tag, "event" in stayed && stayed.event],
            ["Stayed", "Unknown"],
          );
          yield* rested;
        }
        const silent = yield* Effect.forkChild(driver.step(ID));
        yield* TestClock.adjust("30 seconds");
        const stayed = yield* Fiber.join(silent);
        assert.strictEqual(stayed._tag, "Stayed");
        assert.strictEqual(disk.row().revision, 0);
      }),
  );

  it.effect("takes the answer of a look that began before the deadline and ended after it", () =>
    Effect.gen(function* () {
      const { driver } = yield* latch(() => Effect.as(Effect.sleep("5 seconds"), { _tag: "Open" }));
      yield* driver.start(ID, { tries: 0, until: 1000 });
      yield* TestClock.adjust(999);
      const last = yield* Effect.forkChild(driver.step(ID));
      yield* TestClock.adjust("5 seconds");
      const moved = yield* Fiber.join(last);
      assert.deepStrictEqual(
        ["event" in moved && moved.event, "state" in moved && moved.state._tag],
        ["Open", "Opened"],
      );
    }),
  );

  it.effect("gives Deadline to a step that begins at the deadline, and asks nothing", () =>
    Effect.gen(function* () {
      const { driver, tickets } = yield* latch(() => shut());
      yield* driver.start(ID, { tries: 0, until: 1000 });
      const before = yield* driver.step(ID);
      yield* TestClock.adjust(1000);
      const over = yield* driver.step(ID);
      assert.deepStrictEqual(
        [
          "event" in before && before.event,
          "event" in over && over.event,
          "state" in over && over.state._tag,
          tickets.length,
        ],
        ["Shut", "Deadline", "Waiting", 1],
      );
    }),
  );

  it.effect("drops what it found out when another writer changed the record meanwhile", () =>
    Effect.gen(function* () {
      const answers: Array<Effect.Effect<Answer, string>> = [];
      const { driver, disk } = yield* latch(() => answers.shift() ?? open());
      const waiting = { _tag: "Waiting", why: "someone else" };
      answers.push(
        Effect.sync(() => void disk.rows.set(ID, foreign(1, waiting))).pipe(Effect.andThen(open())),
      );
      yield* driver.start(ID, first);
      const moving = yield* driver.step(ID);
      assert.deepStrictEqual(moving, { _tag: "Late", event: "Open" });

      // A stay writes nothing, so nothing has compared the record: the step looks again.
      const busy = yield* latch(() =>
        Effect.suspend(() => {
          busy.disk.rows.set(ID, foreign(1, waiting));
          return Effect.fail("busy");
        }),
      );
      yield* busy.driver.start(ID, first);
      const staying = yield* busy.driver.step(ID);
      assert.deepStrictEqual(staying, { _tag: "Late", event: "Unknown" });
    }),
  );

  it.effect(
    "settles a write that did not answer by its name, and stops when that cannot tell",
    () =>
      Effect.gen(function* () {
        const landed = yield* latch(open);
        yield* landed.driver.start(ID, first);
        landed.disk.fail.push("lost");
        const moved = yield* landed.driver.step(ID);
        assert.strictEqual(moved._tag, "Moved");

        const dropped = yield* latch(open);
        yield* dropped.driver.start(ID, first);
        dropped.disk.fail.push("apply");
        yield* stops(dropped.driver.step(ID), "store");
        assert.strictEqual(dropped.disk.row().revision, 0);

        // Another writer stored the revision this write would have been: it is not this write.
        const taken = yield* latch(open);
        yield* taken.driver.start(ID, first);
        taken.disk.steal.push(foreign(1, { _tag: "Waiting", why: "someone else" }));
        const late = yield* taken.driver.step(ID);
        assert.deepStrictEqual(late, { _tag: "Late", event: "Open" });
        assert.strictEqual(taken.disk.row().write, "someone.1");
      }),
  );

  it.effect(
    "applies a signal once when its write lands, its answer is lost and another follows",
    () =>
      Effect.gen(function* () {
        const { driver, disk } = yield* counter();
        yield* driver.start(ID, { n: 0 });
        disk.fail.push("lost");
        disk.after.push(driver.send(ID, { _tag: "Ping" }));
        yield* stops(driver.send(ID, { _tag: "Crash" }), "store");
        assert.deepStrictEqual(disk.row().state, { format: 1, _tag: "Active", n: 1 });
        assert.strictEqual(disk.row().revision, 2);
      }),
  );

  it.effect("plans a signal again only when another write surely took the place of its own", () =>
    Effect.gen(function* () {
      const { driver, disk } = yield* counter();
      yield* driver.start(ID, { n: 0 });
      disk.steal.push({ ...foreign(1, { _tag: "Active", n: 5 }), owner: disk.row().owner });
      const counted = yield* driver.send(ID, { _tag: "Crash" });
      assert.deepStrictEqual(counted, { _tag: "Active", n: 6 });
      assert.strictEqual(disk.row().revision, 2);
    }),
  );

  it.effect("writes a record whose sync failed again in full, and changes nothing else twice", () =>
    Effect.gen(function* () {
      const { driver, disk } = yield* latch(open);
      yield* driver.start(ID, first);
      disk.fail.push("landed");
      const moved = yield* driver.step(ID);
      assert.strictEqual(moved._tag, "Moved");
      assert.isFalse(disk.unsynced.has(ID));
      assert.deepStrictEqual(disk.causes, ["Started", "Moved"]);

      disk.unsynced.add(ID);
      yield* stops(driver.read(ID), "unconfirmed");
      const ended = yield* driver.step(ID);
      assert.strictEqual(ended._tag, "Final");
      const read = yield* driver.read(ID);
      assert.deepStrictEqual(read, opened);
    }),
  );

  it.effect("confirms the exact write it read, not whatever has its revision by then", () =>
    Effect.gen(function* () {
      const { driver, disk } = yield* latch(open);
      // A visible write is lost, and a newer holder stores another record with the same revision.
      disk.rows.set(ID, foreign(1, trying));
      disk.unsynced.add(ID);
      const theirs = { ...foreign(1, opened, 2), write: "newer.1" };
      disk.seen.push(
        Effect.sync(() => {
          disk.rows.set(ID, theirs);
          disk.unsynced.delete(ID);
        }),
      );
      yield* stops(driver.step(ID), "superseded");
      assert.deepStrictEqual(disk.row(), theirs);
    }),
  );

  it.effect("stops for a record it does not have or a newer holder owns, before asking", () =>
    Effect.gen(function* () {
      const { driver, disk, tickets } = yield* latch(open);
      yield* stops(driver.step(ID), "absent");
      disk.rows.set(ID, foreign(4, trying, 2));
      yield* stops(driver.step(ID), "superseded");
      yield* stops(driver.send(ID, { _tag: "Knock", times: 3 }), "superseded");
      disk.fail.push("read");
      yield* stops(driver.step(ID), "store");
      assert.deepStrictEqual(tickets, []);
    }),
  );

  it.effect("stores that it owns the record before it asks, so the driver before it stops", () =>
    Effect.gen(function* () {
      const disk = memory();
      const old = yield* latch(open, 1, disk);
      yield* old.driver.start(ID, first);
      const during: Array<unknown> = [];
      const newer = yield* latch(
        () =>
          Effect.gen(function* () {
            const older = yield* stoppedBy(old.driver.step(ID));
            during.push(disk.row().holder, older);
            return yield* Effect.fail("busy");
          }),
        2,
        disk,
      );
      yield* newer.driver.step(ID);
      assert.deepStrictEqual(during, [2, "superseded"]);
      assert.deepStrictEqual(old.tickets, []);
      assert.deepStrictEqual(newer.tickets, [
        { machine: "Latch", id: ID, act: 0, holder: 2, revision: 1 },
      ]);
    }),
  );

  it.effect("asks nothing when another driver takes the record first", () =>
    Effect.gen(function* () {
      const { driver, disk, tickets } = yield* latch(open);
      disk.rows.set(ID, foreign(0, trying));
      disk.steal.push({ ...foreign(1, trying), owner: "another" });
      const late = yield* driver.step(ID);
      assert.deepStrictEqual(late, { _tag: "Late", event: "claim" });
      assert.deepStrictEqual([tickets, disk.row().owner], [[], "another"]);
    }),
  );

  it.effect("gives two drivers of one epoch different tickets, and stops the one that lost", () =>
    Effect.gen(function* () {
      const disk = memory();
      const other = yield* latch(shut, 1, disk);
      const one = yield* latch(
        () => Effect.andThen(Effect.orDie(other.driver.step(ID)), open()),
        1,
        disk,
      );
      yield* one.driver.start(ID, first);
      const late = yield* one.driver.step(ID);
      assert.deepStrictEqual(late, { _tag: "Late", event: "Open" });
      assert.deepStrictEqual(
        [...one.tickets, ...other.tickets].map(({ holder, revision }) => [holder, revision]),
        [
          [1, 0],
          [1, 1],
        ],
      );
      yield* stops(one.driver.step(ID), "superseded");
      assert.deepStrictEqual(disk.row().state, {
        format: 1,
        _tag: "Trying",
        tries: 1,
        until: first.until,
      });
    }),
  );

  it.effect("names an act the same when a new driver asks it again, under a higher ticket", () =>
    Effect.gen(function* () {
      const disk = memory();
      const answers = [shut(), Effect.fail("busy")];
      const before = yield* latch(() => answers.shift() ?? open(), 1, disk);
      yield* before.driver.start(ID, first);
      yield* before.driver.step(ID);
      yield* rested;
      yield* before.driver.step(ID);
      const after = yield* latch(open, 2, disk);
      yield* after.driver.step(ID);
      assert.deepStrictEqual(
        [...before.tickets, ...after.tickets].map(({ act, holder, revision }) => [
          act,
          holder,
          revision,
        ]),
        [
          [0, 1, 0],
          [1, 1, 1],
          [1, 2, 2],
        ],
      );
    }),
  );

  it.effect("plans a signal on the state it finds, and dies on one that is impossible", () =>
    Effect.gen(function* () {
      const { driver, disk } = yield* latch(open);
      disk.rows.set(ID, foreign(0, { _tag: "Waiting", why: "shut by the wind" }));
      const soft = yield* driver.send(ID, { _tag: "Knock", times: 1 });
      assert.strictEqual(soft._tag, "Waiting");
      const hard = yield* driver.send(ID, { _tag: "Knock", times: 3 });
      assert.deepStrictEqual(hard, { _tag: "Trying", tries: 1, until: 10 });
      yield* driver.step(ID);
      const knocked = yield* Effect.exit(driver.send(ID, { _tag: "Knock", times: 1 }));
      assert.isTrue(Exit.isFailure(knocked) && Cause.hasDies(knocked.cause));
    }),
  );

  it.effect("paces a state that asks again, not another state with the same question", () =>
    Effect.gen(function* () {
      const disk = memory();
      const seen = () => Effect.succeed({ _tag: "Seen" as const });
      const driver = yield* Driver.make(Starter, {
        store: disk.store,
        holder: 1,
        work: { Starting: seen, Stopping: seen },
      });
      yield* driver.start(ID, {});
      const stayed = yield* driver.step(ID);
      const early = yield* driver.step(ID);
      assert.deepStrictEqual([stayed._tag, early._tag], ["Stayed", "Early"]);
      yield* driver.send(ID, { _tag: "Stop" });
      const stopped = yield* driver.step(ID);
      assert.deepStrictEqual(
        [stopped._tag, "state" in stopped && stopped.state._tag],
        ["Moved", "Done"],
      );
    }),
  );

  it.effect("paces alternating states and repeated deadlines", () =>
    Effect.gen(function* () {
      const cycle = Machine.define({
        id: "Cycle",
        initial: "Start",
        signals: {},
        states: {
          Start: { about: "start", data: { until: Schema.Int }, asks: poll, until: "until" },
          Check: { about: "check", data: {}, asks: poll },
        },
        on: {
          Start: { Seen: { to: "Check" }, Unknown: waitHere, Deadline: waitHere },
          Check: { Seen: { to: "Start", data: () => ({ until: 1000 }) }, Unknown: waitHere },
        },
      });
      const seen = () => Effect.succeed({ _tag: "Seen" as const });
      const driver = yield* Driver.make(cycle, {
        store: memory().store,
        holder: 1,
        work: { Start: seen, Check: seen },
      });
      yield* driver.start(ID, { until: 1000 });
      yield* driver.step(ID);
      yield* driver.step(ID);
      assert.strictEqual((yield* driver.step(ID))._tag, "Early");
      yield* TestClock.adjust("1 second");
      assert.strictEqual((yield* driver.step(ID))._tag, "Stayed");
      assert.strictEqual((yield* driver.step(ID))._tag, "Early");
    }),
  );

  it.effect("runs until a person has to act, resting between two looks of one state", () =>
    Effect.gen(function* () {
      const looks: Array<number> = [];
      const answers = [shut(), shut(), shut()];
      const { driver } = yield* latch(() =>
        Effect.flatMap(Clock.currentTimeMillis, (at) => {
          looks.push(at);
          return answers.shift() ?? open();
        }),
      );
      yield* driver.start(ID, first);
      const running = yield* Effect.forkChild(driver.runUntilBlocked(ID));
      yield* TestClock.adjust("1 minute");
      const blocked = yield* Fiber.join(running);
      assert.deepStrictEqual(blocked, {
        _tag: "Waiting",
        state: { _tag: "Waiting", why: "shut by the wind" },
        waits: "a person",
      });
      assert.deepStrictEqual(looks, [0, 1000, 2000]);
      yield* driver.send(ID, { _tag: "Knock", times: 3 });
      const ended = yield* driver.runUntilBlocked(ID);
      assert.deepStrictEqual(ended, { _tag: "Final", state: { _tag: "Opened", tries: 2 } });
    }),
  );

  it.effect("reads the time after it took the record: a deadline that passed is Deadline", () =>
    Effect.gen(function* () {
      const { driver, disk, tickets } = yield* latch(open);
      disk.rows.set(ID, foreign(0, { _tag: "Trying", tries: 0, until: 1000 }));
      // Taking the record is a write, and this one is slow.
      disk.after.push(Effect.sleep("2500 millis"));
      const stepping = yield* Effect.forkChild(driver.step(ID));
      yield* TestClock.adjust("3 seconds");
      const moved = yield* Fiber.join(stepping);
      assert.deepStrictEqual(["event" in moved && moved.event, tickets], ["Deadline", []]);
    }),
  );

  it.effect(
    "does not take back a record another driver took, also after a start without answer",
    () =>
      Effect.gen(function* () {
        const disk = memory();
        const one = yield* latch(() => Effect.fail("not yet"), 1, disk);
        const other = yield* latch(() => Effect.fail("not yet"), 1, disk);
        // The first write lands, and neither its answer nor the read after it comes back.
        disk.fail.push("lost", "read");
        yield* stops(one.driver.start(ID, first), "store");
        yield* one.driver.start(ID, first);
        yield* one.driver.step(ID);
        yield* other.driver.step(ID);
        yield* rested;
        yield* stops(one.driver.step(ID), "superseded");
        assert.deepStrictEqual([one.tickets.length, other.tickets.length], [1, 1]);
      }),
  );

  it.effect("does not go on while a handler it gave up on is still running", () =>
    Effect.gen(function* () {
      let applied = false;
      const { driver } = yield* latch(() =>
        Effect.uninterruptible(
          Effect.andThen(
            Effect.sleep("1 minute"),
            Effect.sync(() => {
              applied = true;
              return { _tag: "Open" as const };
            }),
          ),
        ),
      );
      yield* driver.start(ID, first);
      const stepping = yield* Effect.forkChild(driver.step(ID));
      yield* TestClock.adjust("30 seconds");
      assert.isUndefined(stepping.pollUnsafe());
      yield* TestClock.adjust("30 seconds");
      const stayed = yield* Fiber.join(stepping);
      assert.deepStrictEqual([stayed._tag, applied], ["Stayed", true]);
    }),
  );

  it.effect("ends interrupted and writes nothing when the cleanup of its handler dies too", () =>
    Effect.gen(function* () {
      let cleaned = false;
      const { driver, disk } = yield* latch(() =>
        Effect.ensuring(
          Effect.never,
          Effect.suspend(() => {
            cleaned = true;
            return Effect.die("the cleanup broke");
          }),
        ),
      );
      yield* driver.start(ID, first);
      const stepping = yield* Effect.forkChild(driver.step(ID));
      yield* TestClock.adjust("1 second");
      yield* Fiber.interrupt(stepping);
      const exit = yield* Fiber.await(stepping);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
      assert.deepStrictEqual([cleaned, disk.row().revision], [true, 0]);
    }),
  );

  it.effect("dies when one record is stepped twice at once", () =>
    Effect.gen(function* () {
      const { driver } = yield* latch(() => Effect.never);
      yield* driver.start(ID, first);
      const stepping = yield* Effect.forkChild(driver.step(ID));
      yield* Effect.yieldNow;
      const second = yield* Effect.exit(driver.step(ID));
      assert.isTrue(Exit.isFailure(second) && Cause.hasDies(second.cause));
      yield* Fiber.interrupt(stepping);
    }),
  );
});
