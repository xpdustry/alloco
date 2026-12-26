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
  Settling: (state) => watch(state.settleSeconds),
  Accepted: () => Effect.succeed({ _tag: "Kept" } as const),
  Clearing: () => Effect.succeed({ _tag: "Dropped" } as const),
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
  const driver = yield* Driver.make(Updater, { store, holder: 1, work: { ...well, ...work } });
  yield* driver.start(ID, { ...initial, ...first });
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
  const resume = (signal: Machine.Signal<typeof Updater> = { _tag: "Resume" }) =>
    Effect.andThen(driver.send(ID, signal), run);
  return { run, resume };
});

describe("UpdaterMachine", () => {
  it.effect("ends done or rolled back whatever one thing goes wrong", () =>
    Effect.gen(function* () {
      yield* explore(sound, 1);
      yield* explore({ ...sound, candidate: "never ready" }, 1);
      yield* explore({ ...sound, candidate: "broken" }, 1);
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
        assert.include(broken, "accepted a version that was not up for the settle period");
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
      const kept = Effect.map(Clock.currentTimeMillis, (at) => {
        acceptedAt = at;
        return { _tag: "Kept" } as const;
      });
      const { run } = yield* update({ Accepted: () => kept }, { settleSeconds: 15 });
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
      assert.include("failure" in ended && ended.failure, "After 5s the new version was not ready");
      assert.include("failure" in ended && ended.failure, "it is migrating");
    }),
  );

  it.effect("goes back to waiting when the version stops being ready, with the time it had", () =>
    Effect.gen(function* () {
      const lost = { _tag: "NotReady", seen: "it lost its database" } as const;
      const watches = [Effect.succeed(lost)];
      const looks = [Effect.succeed(isReady)];
      const { run } = yield* update({
        Awaiting: () => looks.shift() ?? Effect.succeed(lost),
        Settling: (state) => watches.shift() ?? watch(state.settleSeconds),
      });
      const ended = yield* run;
      assert.strictEqual(ended._tag, "RolledBack");
      assert.include("failure" in ended && ended.failure, "it lost its database");
    }),
  );

  it.effect("returns to the person when the engine is silent, and rolls nothing back", () =>
    Effect.gen(function* () {
      const silent: ReadonlyArray<readonly [Partial<Work>, string]> = [
        [{ Starting: () => busy }, "Starting"],
        [{ Awaiting: () => busy }, "Awaiting"],
        [{ Settling: () => busy }, "Settling"],
        [{ Accepted: () => busy }, "Accepted"],
        [{ Clearing: () => busy }, "Clearing"],
      ];
      for (const [work, back] of silent) {
        yield* TestClock.setTime(0);
        const { run } = yield* update(work);
        const blocked = yield* run;
        assert.deepStrictEqual([blocked._tag, "back" in blocked && blocked.back], ["Paused", back]);
        assert.include("needs" in blocked && blocked.needs, "alloco update resume");
        assert.deepStrictEqual([mayBoot(blocked), settled(blocked)], ["candidate", false]);
      }
    }),
  );

  it.effect(
    "goes on from where it paused when the person resumes, with the deadline they give",
    () =>
      Effect.gen(function* () {
        const answers = [busy, busy, busy, busy, busy, busy, busy, busy];
        const { run, resume } = yield* update({
          Awaiting: () => answers.shift() ?? Effect.succeed(isReady),
        });
        const paused = yield* run;
        assert.strictEqual(paused._tag, "Paused");
        const ended = yield* resume({ _tag: "Resume", deadlineSeconds: 90 });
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
});
