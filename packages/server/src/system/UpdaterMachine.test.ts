import * as Driver from "@alloco/core/machines/Driver.ts";
import type * as Machine from "@alloco/core/machines/Machine.ts";
import * as TestWorld from "@alloco/core/machines/TestWorld.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { explore, initial, type Knobs, sound, world } from "./TestUpdaterMachine.ts";
import { mayBoot, settled, Updater } from "./UpdaterMachine.ts";

const found = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.exit(effect), (exit) => (Exit.isFailure(exit) ? String(exit.cause) : ""));

const ID = "update";
type Work = Driver.Work<typeof Updater, string, never>;

const copied = { _tag: "Copied", backup: { database: "d", settings: "s" } } as const;
const started = { _tag: "Started" } as const;
const isReady = { _tag: "Ready" } as const;
const busy = Effect.fail("the engine does not answer");
const watch = (seconds: number) =>
  Effect.as(Effect.sleep(`${seconds} seconds`), { _tag: "Stayed" } as const);
/** Handlers of an update that goes well. The watch takes the settle period. */
const well: Work = {
  HandingOver: () => Effect.succeed(copied),
  Starting: () => Effect.succeed(started),
  Awaiting: () => Effect.succeed(isReady),
  Judging: () => Effect.succeed(isReady),
  Settling: (state) => watch(state.settleSeconds),
  Clearing: () => Effect.succeed({ _tag: "Dropped" } as const),
  Accepted: () => Effect.succeed({ _tag: "Recorded" } as const),
  Returned: () => Effect.succeed({ _tag: "Recorded" } as const),
  RollingBack: () => Effect.succeed({ _tag: "Restored" } as const),
  AwaitingPrevious: () => Effect.succeed(started),
  CheckingPrevious: () => Effect.succeed(isReady),
};

/** An update in memory, with `work` in place of some handlers of one that goes well. */
const update = Effect.fnUntraced(function* (
  work: Partial<Work>,
  first: Partial<Machine.Initial<typeof Updater>> = {},
) {
  let row: Driver.Stored | undefined;
  const write = (expected: string | null, next: Driver.Stored) =>
    Effect.sync(() => {
      if ((row?.write ?? null) !== expected) return false;
      row = next;
      return true;
    });
  const store = Driver.store<never>({
    read: () =>
      Effect.sync(() =>
        Option.map(Option.fromNullishOr(row), (now) => ({ ...now, durable: true })),
      ),
    apply: ({ expected, next }) => write(expected, next),
    confirm: (_, record) => write(record.write, record),
  });
  /** An updater as a process makes it when it starts, on the record of the one before. */
  const updater = Effect.fnUntraced(function* (work: Partial<Work>) {
    const look = work.Awaiting ?? well.Awaiting;
    // The look that decides asks what every look asks.
    const all: Work = {
      ...well,
      Judging: (state, ticket) => look({ ...state, _tag: "Awaiting" }, ticket),
      ...work,
    };
    const driver = yield* Driver.make(Updater, { store, holder: 1, work: all });
    /** Runs until the update has ended or waits for a person, however long that takes. */
    const run = Effect.gen(function* () {
      const running = yield* Effect.forkChild(driver.runUntilBlocked(ID));
      // A second at a time: one long step would wake every wait at the same late time.
      for (let seconds = 0; running.pollUnsafe() === undefined && seconds < 3600; seconds++) {
        yield* TestClock.adjust("1 second");
      }
      const blocked = yield* Fiber.join(running);
      return blocked.state;
    });
    const send = (signal: Machine.Signal<typeof Updater> = { _tag: "Resume" }) =>
      driver.send(ID, signal);
    /** Steps until the update is in `state`, with no time passing. */
    const reach = Effect.fnUntraced(function* (state: string) {
      for (let steps = 0; steps < 20; steps++) {
        const now = yield* driver.read(ID);
        if (now._tag === state) return now;
        yield* driver.step(ID);
      }
      return assert.fail(`the update did not get to ${state}`);
    });
    /** Asks once and ends, as a process does that dies while its question is out. */
    const dying = Effect.gen(function* () {
      const asking = yield* Effect.forkChild(driver.step(ID));
      yield* TestClock.adjust("1 second");
      yield* Fiber.interrupt(asking);
    });
    return { driver, run, send, resume: () => Effect.andThen(send(), run), reach, dying };
  });
  const one = yield* updater(work);
  yield* one.driver.start(ID, { ...initial, ...first });
  return { ...one, updater };
});

describe("UpdaterMachine", () => {
  it.effect("ends done or rolled back whatever one thing goes wrong", () =>
    Effect.gen(function* () {
      yield* explore(sound, 1);
      yield* explore({ ...sound, candidate: "slow" }, 1);
      yield* explore({ ...sound, candidate: "never ready" }, 1);
      yield* explore({ ...sound, candidate: "restless" }, 1);
      yield* explore({ ...sound, candidate: "broken" }, 1);
    }),
  );

  it.effect("holds when an updater that ended starts again after every deadline has passed", () =>
    Effect.gen(function* () {
      yield* explore({ ...sound, restart: "late" }, 1);
      yield* explore({ ...sound, restart: "late", candidate: "slow" }, 1);
      yield* explore({ ...sound, restart: "late", candidate: "never ready" }, 1);
    }),
  );

  it.effect("holds for a node that reads a state a power cut can take back", () =>
    explore({ ...sound, reader: "visible" }, 1),
  );

  it.effect("holds without the lock too: a second updater changes nothing", () =>
    TestWorld.explore(Updater, { world: world(sound), faults: 1 }),
  );

  it.effect("holds when the updater runs by itself, as its command does", () =>
    Effect.gen(function* () {
      const options = (knobs: Knobs) =>
        ({ world: world(knobs), faults: 1, exclusive: "its lock", through: "run" }) as const;
      const quiet = yield* TestWorld.replay(Updater, options(sound), []);
      for (const [at, among] of quiet.entries()) {
        for (const pick of among.filter((each) => each === "crash" || each === "power-cut")) {
          yield* TestWorld.replay(Updater, options(sound), [{ at, pick }]);
        }
      }
      yield* TestWorld.replay(Updater, options({ ...sound, candidate: "broken" }), []);
    }),
  );

  it.effect("finds the node that takes changes before the copies are gone", () =>
    Effect.gen(function* () {
      const broken = yield* found(explore({ ...sound, changes: "accepted" }, 1));
      assert.include(broken, "the node took changes while a copy could still replace them");
    }),
  );

  it.effect(
    "finds the watch that trusts its looks, when the new version restarts between two",
    () =>
      Effect.gen(function* () {
        const broken = yield* found(explore({ ...sound, watch: "trusts" }, 2));
        assert.include(broken, "accepted a version that was not up all through its watch");
      }),
  );

  it.effect("finds the watch that takes half the settle period, with nothing going wrong", () =>
    Effect.gen(function* () {
      const broken = yield* found(explore({ ...sound, watch: "hasty" }, 0));
      assert.include(broken, "accepted a version that was not watched for the settle period");
    }),
  );

  it.effect("finds the watch that takes a look without an answer for ready", () =>
    Effect.gen(function* () {
      const broken = yield* found(explore({ ...sound, watch: "deaf" }, 1));
      assert.include(broken, "accepted a version after a look of its watch got no answer");
    }),
  );

  it.effect("finds the failed version opening the store once the rollback has ended", () =>
    Effect.gen(function* () {
      const failing: Knobs = { ...sound, candidate: "broken" };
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
});

describe("an update, as the one before the machine behaves", () => {
  it.effect("gives a copy the time of its own budget, and makes it once", () =>
    Effect.gen(function* () {
      let copies = 0;
      const slow = Effect.suspend(() => {
        copies += 1;
        return Effect.as(Effect.sleep("31 seconds"), copied);
      });
      const { run } = yield* update(
        { HandingOver: () => slow },
        { copySeconds: 60, until: 60_000 },
      );
      const ended = yield* run;
      assert.deepStrictEqual([ended._tag, copies], ["Done", 1]);
    }),
  );

  it.effect("accepts a version that is ready, with a deadline at or below the settle period", () =>
    Effect.gen(function* () {
      for (const deadlineSeconds of [1, 15, 60]) {
        yield* TestClock.setTime(0);
        const { run } = yield* update({}, { deadlineSeconds, settleSeconds: 15 });
        const ended = yield* run;
        assert.strictEqual(ended._tag, "Done");
      }
    }),
  );

  it.effect("takes the settle period before it accepts, on the clock of the watch", () =>
    Effect.gen(function* () {
      let acceptedAt = -1;
      const dropped = Effect.map(Clock.currentTimeMillis, (at) => {
        acceptedAt = at;
        return { _tag: "Dropped" } as const;
      });
      const { run } = yield* update({ Clearing: () => dropped }, { settleSeconds: 15 });
      yield* run;
      assert.isAtLeast(acceptedAt, 15_000);
    }),
  );

  it.effect("rolls back a version that says it is not ready until its deadline", () =>
    Effect.gen(function* () {
      const migrating = { _tag: "NotReady", seen: "it is migrating" } as const;
      const { run } = yield* update({ Awaiting: () => Effect.succeed(migrating) });
      const ended = yield* run;
      assert.strictEqual(ended._tag, "RolledBack");
      assert.include("failure" in ended && ended.failure, "it is migrating");
    }),
  );

  it.effect("watches again while the version has time to get ready, and rolls back after it", () =>
    Effect.gen(function* () {
      const lost = { _tag: "NotReady", seen: "it lost its database" } as const;
      let watches = 0;
      const unsteady = Effect.sync(() => ((watches += 1), lost));
      // It says ready at once, and never stays so: one watch a second until its five are over.
      const { run } = yield* update({ Settling: () => unsteady });
      const ended = yield* run;
      assert.strictEqual(ended._tag, "RolledBack");
      assert.strictEqual("failure" in ended && ended.failure, lost.seen);
      assert.isAbove(watches, 1);

      yield* TestClock.setTime(0);
      const once = [Effect.succeed(lost)];
      const steady = yield* update({
        Settling: (state) => once.shift() ?? watch(state.settleSeconds),
      });
      const done = yield* steady.run;
      assert.strictEqual(done._tag, "Done");
    }),
  );

  it.effect("says how long it waited for a call that never answered", () =>
    Effect.gen(function* () {
      const { run } = yield* update({ Starting: () => Effect.never });
      const blocked = yield* run;
      assert.strictEqual(blocked._tag, "Paused");
      // The time of the state is 5 seconds, and the call was cut at the limit of its question.
      assert.include("needs" in blocked && blocked.needs, "not started the new version in 1800s");
    }),
  );

  it.effect("waits for a host binary that takes longer to put back than a look", () =>
    Effect.gen(function* () {
      const slow = Effect.as(Effect.sleep("31 seconds"), isReady);
      const { run } = yield* update({
        Starting: () => refused,
        CheckingPrevious: () => slow,
      });
      const ended = yield* run;
      assert.strictEqual(ended._tag, "RolledBack");
    }),
  );

  it.effect("returns to the person when the engine is silent, and rolls nothing back", () =>
    Effect.gen(function* () {
      const silent: ReadonlyArray<readonly [Partial<Work>, string]> = [
        [{ Starting: () => busy }, "Starting"],
        [{ Awaiting: () => busy }, "Awaiting"],
        [{ Settling: () => busy }, "Settling"],
        [{ Clearing: () => busy }, "Clearing"],
      ];
      for (const [work, back] of silent) {
        yield* TestClock.setTime(0);
        const { run } = yield* update(work);
        const blocked = yield* run;
        assert.deepStrictEqual([blocked._tag, "back" in blocked && blocked.back], ["Paused", back]);
        assert.include("needs" in blocked && blocked.needs, "alloco update resume");
        // Once it is accepted, a node of a later start may boot too, and none takes changes yet.
        const may = back === "Clearing" ? "any" : "candidate";
        assert.deepStrictEqual([mayBoot(blocked), settled(blocked)], [may, false]);
      }
    }),
  );

  it.effect(
    "goes on from where it paused when the person resumes, with the deadline they give",
    () =>
      Effect.gen(function* () {
        const answers = Array.from({ length: 12 }, () => busy);
        const { run, send } = yield* update({
          Awaiting: () => answers.shift() ?? Effect.succeed(isReady),
        });
        const paused = yield* run;
        assert.strictEqual(paused._tag, "Paused");
        yield* send({ _tag: "Resume", deadlineSeconds: 90 });
        const ended = yield* run;
        assert.deepStrictEqual([ended._tag, ended.deadlineSeconds], ["Done", 90]);
      }),
  );

  it.effect("rolls back when the hand-over is refused: the old node may be stopped by then", () =>
    Effect.gen(function* () {
      const attempts = [Effect.fail("the answer was lost after the old node was stopped")];
      const refused = Effect.succeed({
        _tag: "Refused",
        reason: "an operation is not finished",
      } as const);
      const { run } = yield* update({ HandingOver: () => attempts.shift() ?? refused });
      const ended = yield* run;
      assert.strictEqual(ended._tag, "RolledBack");
      assert.deepStrictEqual(
        ["backup" in ended && ended.backup, "failure" in ended && ended.failure],
        [null, "an operation is not finished"],
      );
    }),
  );

  it.effect("waits for a person when the rollback cannot go on, and resumes where it stopped", () =>
    Effect.gen(function* () {
      const broken = Effect.succeed({ _tag: "Refused", reason: "the image is broken" } as const);
      const mismatch = { _tag: "Refused", reason: "the copy does not match" } as const;
      const restores = [Effect.succeed(mismatch)];
      const starts = [busy, busy, busy, busy, busy, busy, busy, busy];
      let restored = 0;
      const restore = Effect.sync(() => {
        restored += 1;
        return { _tag: "Restored" } as const;
      });
      const { run, resume } = yield* update({
        Starting: () => broken,
        RollingBack: () => restores.shift() ?? restore,
        AwaitingPrevious: () => starts.shift() ?? Effect.succeed(started),
      });
      const first = yield* run;
      assert.deepStrictEqual(
        [first._tag, "back" in first && first.back, mayBoot(first)],
        ["Stuck", "RollingBack", "none"],
      );
      const second = yield* resume();
      assert.deepStrictEqual(
        [second._tag, "back" in second && second.back, mayBoot(second)],
        ["Stuck", "AwaitingPrevious", "previous"],
      );
      const ended = yield* resume();
      // The copies were put back once: the previous version writes to the store since.
      assert.deepStrictEqual([ended._tag, restored], ["RolledBack", 1]);
    }),
  );

  const migrating = { _tag: "NotReady", seen: "it is migrating" } as const;
  const restored = { _tag: "Restored" } as const;

  it.effect("does not roll back on what the updater before it saw: it looks for itself", () =>
    Effect.gen(function* () {
      const looks = [Effect.succeed(migrating)];
      let rollbacks = 0;
      const work: Partial<Work> = {
        Awaiting: () => looks.shift() ?? Effect.succeed(isReady),
        RollingBack: () => Effect.sync(() => ((rollbacks += 1), restored)),
      };
      const one = yield* update(work, { deadlineSeconds: 2, settleSeconds: 15 });
      yield* one.reach("Awaiting");
      const seen = yield* one.driver.step(ID);
      assert.deepStrictEqual([seen._tag, "event" in seen && seen.event], ["Stayed", "NotReady"]);
      // The updater dies, the new version gets ready, and half a minute later another one starts.
      yield* TestClock.adjust("30 seconds");
      const two = yield* one.updater(work);
      const ended = yield* two.run;
      assert.deepStrictEqual([ended._tag, rollbacks, looks.length], ["Done", 0, 0]);
    }),
  );

  it.effect("gives the new version its whole time again, or the time the person resumes with", () =>
    Effect.gen(function* () {
      const looks = [Effect.succeed(migrating)];
      const work: Partial<Work> = { Awaiting: () => looks.shift() ?? Effect.succeed(isReady) };
      const one = yield* update(work, { deadlineSeconds: 2, settleSeconds: 15 });
      yield* one.reach("Awaiting");
      yield* one.driver.step(ID);
      yield* TestClock.adjust("30 seconds");
      const two = yield* one.updater(work);
      const again = yield* two.send({ _tag: "Resume", deadlineSeconds: 90 });
      assert.deepStrictEqual(
        [again._tag, again.deadlineSeconds, "until" in again && again.until],
        ["Awaiting", 90, 120_000],
      );
      const ended = yield* two.run;
      assert.strictEqual(ended._tag, "Done");
    }),
  );

  it.effect("takes the answer of the look that was out when the deadline passed", () =>
    Effect.gen(function* () {
      let rollbacks = 0;
      const rollback = Effect.sync(() => ((rollbacks += 1), restored));
      const late = <A>(answer: Effect.Effect<A, string>) =>
        Effect.andThen(Effect.sleep("1200 millis"), answer);
      // The second look begins before the deadline of two seconds, and ends after it.
      const ready = [Effect.succeed(migrating), late(Effect.succeed(isReady))];
      const healthy = yield* update(
        { Awaiting: () => ready.shift() ?? Effect.succeed(isReady), RollingBack: () => rollback },
        { deadlineSeconds: 2, settleSeconds: 15 },
      );
      const done = yield* healthy.run;
      assert.deepStrictEqual([done._tag, rollbacks], ["Done", 0]);

      yield* TestClock.setTime(0);
      const silent = [Effect.succeed(migrating), late(busy)];
      const unknown = yield* update(
        { Awaiting: () => silent.shift() ?? busy, RollingBack: () => rollback },
        { deadlineSeconds: 2, settleSeconds: 15 },
      );
      // The look before it said not ready. The last one said nothing: that is no failure.
      const paused = yield* unknown.run;
      assert.deepStrictEqual(
        [paused._tag, "back" in paused && paused.back, rollbacks],
        ["Paused", "Awaiting", 0],
      );
    }),
  );

  it.effect("watches the whole settle period again after the updater died in a watch", () =>
    Effect.gen(function* () {
      let acceptedAt = -1;
      const dropped = Effect.map(Clock.currentTimeMillis, (at) => {
        acceptedAt = at;
        return { _tag: "Dropped" } as const;
      });
      const work: Partial<Work> = { Clearing: () => dropped };
      const one = yield* update(work, { deadlineSeconds: 2, settleSeconds: 15 });
      yield* one.reach("Settling");
      yield* one.dying;
      yield* TestClock.adjust("15 seconds");
      const two = yield* one.updater(work);
      const again = yield* two.send({ _tag: "Resume", deadlineSeconds: 90 });
      assert.deepStrictEqual(
        [again._tag, "readyBy" in again && again.readyBy, "until" in again && again.until],
        ["Settling", 16_000 + 90_000, 16_000 + 90_000 + 20_000],
      );
      const ended = yield* two.run;
      assert.strictEqual(ended._tag, "Done");
      assert.isAtLeast(acceptedAt, 16_000 + 15_000);
    }),
  );

  /** A day in: the wall clock can be set an hour back from here. */
  const NOON = 86_400_000;
  const refused = Effect.succeed({ _tag: "Refused", reason: "the image is broken" } as const);
  const stayed = Effect.succeed({ _tag: "Stayed" } as const);
  /** Every state that asks, how an update gets there, and the seconds its question gets. */
  const asking: ReadonlyArray<readonly [string, Partial<Work>, number, number]> = [
    ["HandingOver", {}, 5, 5],
    ["Starting", {}, 5, 5],
    ["Awaiting", {}, 5, 90],
    // The time to get ready, in which the watch may start again, then the settle period.
    ["Settling", {}, 12, 97],
    ["Clearing", { Settling: () => stayed }, 5, 5],
    ["RollingBack", { Starting: () => refused }, 5, 5],
    ["AwaitingPrevious", { Starting: () => refused }, 5, 5],
    ["CheckingPrevious", { Starting: () => refused }, 5, 90],
  ];

  it.effect.each(asking)(
    "gives %s its whole time when an updater starts again, whatever the wall clock says by then",
    ([state, way, seconds, given]) =>
      Effect.gen(function* () {
        const corrections = [
          [0, undefined],
          [3_600_000, undefined],
          [-3_600_000, 90],
        ] as const;
        for (const [correction, deadlineSeconds] of corrections) {
          yield* TestClock.setTime(NOON);
          const one = yield* update(
            { ...way, [state]: () => Effect.never },
            { until: NOON + 5000 },
          );
          yield* one.reach(state);
          yield* one.dying;
          yield* TestClock.setTime(NOON + 1000 + correction);
          const two = yield* one.updater(way);
          const resume = deadlineSeconds === undefined ? {} : { deadlineSeconds };
          const again = yield* two.send({ _tag: "Resume", ...resume });
          const budget = deadlineSeconds === undefined ? seconds : given;
          assert.deepStrictEqual(
            [again._tag, "until" in again && again.until],
            [state, NOON + 1000 + correction + budget * 1000],
          );
          const ended = yield* two.run;
          assert.strictEqual(ended._tag, "failure" in again ? "RolledBack" : "Done");
        }
      }),
  );

  it.effect("rolls nothing back when an updater starts late and nobody told it to resume", () =>
    Effect.gen(function* () {
      // The new version got its time, so one look decides: it is ready by now.
      const forward = [
        ["Starting", "Paused", "Starting"],
        ["Awaiting", "Done", false],
        ["Settling", "Paused", "Settling"],
        ["Clearing", "Paused", "Clearing"],
      ] as const;
      for (const [state, ends, back] of forward) {
        yield* TestClock.setTime(0);
        let rollbacks = 0;
        const way: Partial<Work> = {
          Settling: () => stayed,
          RollingBack: () => Effect.sync(() => ((rollbacks += 1), restored)),
        };
        const one = yield* update({ ...way, [state]: () => Effect.never });
        yield* one.reach(state);
        yield* one.dying;
        yield* TestClock.adjust("1 hour");
        const two = yield* one.updater(way);
        const blocked = yield* two.run;
        assert.deepStrictEqual(
          [blocked._tag, "back" in blocked && blocked.back, rollbacks],
          [ends, back, 0],
        );
      }
    }),
  );
});
