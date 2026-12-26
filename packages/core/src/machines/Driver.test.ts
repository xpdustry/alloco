import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as Driver from "./Driver.ts";
import type * as Machine from "./Machine.ts";
import { Latch } from "./TestMachines.ts";

type Answer = { readonly _tag: "Open" } | { readonly _tag: "Shut"; readonly by: string };

const ID = "front";

/**
 * A store in memory. `fail` names the next calls that do not answer. `landed` writes first, and
 * leaves the write visible only: its sync failed.
 */
const memory = () => {
  const rows = new Map<string, Driver.Stored>();
  const unsynced = new Set<string>();
  const fail: Array<"read" | "write" | "landed"> = [];
  /** What another writer stores in place of the next write, which then does not answer. */
  const steal: Array<Driver.Stored> = [];
  const next = (call: "read" | "write") => {
    const at = fail.findIndex((each) => each === call || (call === "write" && each === "landed"));
    return at === -1 ? undefined : fail.splice(at, 1)[0];
  };
  const store = Driver.store({
    read: (id) =>
      Effect.suspend(() =>
        next("read") === undefined
          ? Effect.succeed(
              Option.map(Option.fromNullishOr(rows.get(id)), (row) => ({
                ...row,
                durable: !unsynced.has(id),
              })),
            )
          : Effect.fail("the disk does not answer"),
      ),
    write: (id, expected, row) =>
      Effect.suspend(() => {
        const stolen = steal.shift();
        if (stolen !== undefined) {
          rows.set(id, stolen);
          return Effect.fail("the answer was lost");
        }
        const failing = next("write");
        if (failing === "write") return Effect.fail("the disk does not answer");
        const matches = (rows.get(id)?.revision ?? null) === expected;
        if (matches) rows.set(id, row);
        if (matches && failing === undefined) unsynced.delete(id);
        if (failing === undefined) return Effect.succeed(matches);
        unsynced.add(id);
        return Effect.fail("the sync failed");
      }),
  });
  return { rows, fail, steal, unsynced, store };
};

const setup = (answer: (ticket: Driver.Ticket) => Effect.Effect<Answer, string>, holder = 1) => {
  const disk = memory();
  const tickets: Array<Driver.Ticket> = [];
  const driver = Driver.make(Latch, {
    store: disk.store,
    holder,
    work: {
      Trying: (_, ticket) => {
        tickets.push(ticket);
        return answer(ticket);
      },
    },
  });
  return { ...disk, tickets, driver };
};

const open = () => Effect.succeed<Answer>({ _tag: "Open" });
const first = { tries: 0, until: 3_600_000 };
const trying: Machine.State<typeof Latch> = { _tag: "Trying", ...first };
const opened: Machine.State<typeof Latch> = { _tag: "Opened", tries: 1 };

const stoppedBy = <A>(effect: Effect.Effect<A, Driver.Stopped>) =>
  Effect.map(Effect.exit(effect), (exit) =>
    Exit.isFailure(exit)
      ? Option.getOrUndefined(Option.map(Cause.findErrorOption(exit.cause), ({ reason }) => reason))
      : undefined,
  );

describe("Driver", () => {
  it.effect("starts once, and moves on an answer with the ticket it asked under", () =>
    Effect.gen(function* () {
      const { driver, rows, tickets } = setup(open);
      yield* driver.start(ID, first);
      const again = yield* driver.start(ID, { tries: 9, until: 1 });
      assert.deepStrictEqual(again, trying);
      const moved = yield* driver.step(ID);
      assert.deepStrictEqual(moved, { _tag: "Moved", from: trying, state: opened, event: "Open" });
      assert.deepStrictEqual(tickets, [{ machine: "Latch", id: ID, holder: 1, revision: 0 }]);
      assert.deepStrictEqual(rows.get(ID), { revision: 1, holder: 1, state: opened });
      const ended = yield* driver.step(ID);
      assert.strictEqual(ended._tag, "Final");
    }),
  );

  it.effect(
    "takes a failure, a defect and no answer in time for Unknown, never for an answer",
    () =>
      Effect.gen(function* () {
        const asks: ReadonlyArray<Effect.Effect<Answer, string>> = [
          Effect.fail("connection refused"),
          Effect.die("a bug in the handler"),
          Effect.never,
        ];
        for (const answer of asks) {
          const { driver, rows } = setup(() => answer);
          yield* driver.start(ID, first);
          const stepping = yield* Effect.forkChild(driver.step(ID));
          yield* TestClock.adjust("30 seconds");
          const stayed = yield* Fiber.join(stepping);
          assert.strictEqual(stayed._tag, "Stayed");
          assert.strictEqual(stayed._tag === "Stayed" && stayed.event, "Unknown");
          assert.strictEqual(rows.get(ID)?.revision, 0);
        }
      }),
  );

  it.effect("gives Deadline instead of asking once the state's time has passed", () =>
    Effect.gen(function* () {
      const { driver, tickets } = setup(open);
      yield* driver.start(ID, { tries: 0, until: 1000 });
      yield* TestClock.adjust("1 second");
      const moved = yield* driver.step(ID);
      assert.deepStrictEqual(moved._tag === "Moved" && moved.state, {
        _tag: "Waiting",
        why: "nobody answered in time",
      });
      assert.lengthOf(tickets, 0);
    }),
  );

  it.effect("drops an answer when the state changed while it was asked", () =>
    Effect.gen(function* () {
      const disk = memory();
      const other = Driver.make(Latch, { store: disk.store, holder: 1, work: { Trying: open } });
      const driver = Driver.make(Latch, {
        store: disk.store,
        holder: 1,
        work: {
          Trying: () => Effect.as(other.step(ID), { _tag: "Shut", by: "wind" } as const),
        },
      });
      yield* driver.start(ID, first);
      const seen1 = yield* driver.step(ID);
      assert.deepStrictEqual(seen1, { _tag: "Late", event: "Shut" });
      assert.deepStrictEqual(disk.rows.get(ID)?.state, opened);
    }),
  );

  it.effect("reads again after a write that did not answer, and acts on what it finds", () =>
    Effect.gen(function* () {
      const landed = setup(open);
      yield* landed.driver.start(ID, first);
      landed.fail.push("landed");
      const moved = yield* landed.driver.step(ID);
      assert.strictEqual(moved._tag, "Moved");

      const lost = setup(open);
      yield* lost.driver.start(ID, first);
      lost.fail.push("write");
      const seen2 = yield* stoppedBy(lost.driver.step(ID));
      assert.strictEqual(seen2, "store");
      assert.strictEqual(lost.rows.get(ID)?.revision, 0);
      const retried = yield* lost.driver.step(ID);
      assert.strictEqual(retried._tag, "Moved");

      const unborn = setup(open);
      unborn.fail.push("write");
      const refused = yield* stoppedBy(unborn.driver.start(ID, first));
      assert.strictEqual(refused, "store");
      assert.isFalse(unborn.rows.has(ID));

      const blind = setup(open);
      yield* blind.driver.start(ID, first);
      blind.fail.push("landed", "read");
      const seen3 = yield* stoppedBy(blind.driver.step(ID));
      assert.strictEqual(seen3, "store");
    }),
  );

  it.effect(
    "writes a state that is only visible again before it acts, and refuses it to a reader",
    () =>
      Effect.gen(function* () {
        const { driver, rows, unsynced, tickets } = setup(() =>
          Effect.sync(() => {
            assert.isFalse(unsynced.has(ID));
            return { _tag: "Open" } as const;
          }),
        );
        rows.set(ID, { revision: 0, holder: 1, state: trying });
        unsynced.add(ID);
        const seen4 = yield* stoppedBy(driver.read(ID));
        assert.strictEqual(seen4, "unconfirmed");
        assert.isTrue(unsynced.has(ID));
        yield* driver.step(ID);
        assert.lengthOf(tickets, 1);
        const seen5 = yield* driver.read(ID);
        assert.deepStrictEqual(seen5, opened);
      }),
  );

  it.effect("takes a write whose sync failed for unknown, and writes it again from the start", () =>
    Effect.gen(function* () {
      const { driver, rows, unsynced, fail } = setup(open);
      yield* driver.start(ID, first);
      fail.push("landed");
      const moved = yield* driver.step(ID);
      assert.strictEqual(moved._tag, "Moved");
      assert.isFalse(unsynced.has(ID));
      assert.deepStrictEqual(rows.get(ID), { revision: 1, holder: 1, state: opened });
    }),
  );

  it.effect("does not take another writer's state at its revision for its own write", () =>
    Effect.gen(function* () {
      const { driver, rows, steal } = setup(open);
      yield* driver.start(ID, first);
      const theirs = { revision: 1, holder: 1, state: { _tag: "Waiting", why: "shut" } };
      steal.push(theirs);
      const late = yield* driver.step(ID);
      assert.deepStrictEqual(late, { _tag: "Late", event: "Open" });
      assert.deepStrictEqual(rows.get(ID), theirs);
    }),
  );

  it.effect("stops for a state it does not have or a newer holder wrote, before asking", () =>
    Effect.gen(function* () {
      const { driver, rows, tickets } = setup(open);
      const seen6 = yield* stoppedBy(driver.step(ID));
      assert.strictEqual(seen6, "absent");
      rows.set(ID, { revision: 4, holder: 2, state: trying });
      const seen7 = yield* stoppedBy(driver.step(ID));
      assert.strictEqual(seen7, "superseded");
      const seen8 = yield* stoppedBy(driver.read(ID));
      assert.strictEqual(seen8, "superseded");
      assert.lengthOf(tickets, 0);
      const newer = setup(open, 3);
      newer.rows.set(ID, { revision: 4, holder: 2, state: trying });
      yield* newer.driver.step(ID);
      assert.deepStrictEqual(newer.rows.get(ID), { revision: 5, holder: 3, state: opened });
    }),
  );

  it.effect("plans a signal on the state it finds, and dies on one that is impossible", () =>
    Effect.gen(function* () {
      const { driver, rows } = setup(open);
      rows.set(ID, { revision: 0, holder: 1, state: { _tag: "Waiting", why: "shut" } });
      const waiting = yield* driver.step(ID);
      assert.strictEqual(waiting._tag, "Waiting");
      const soft = yield* driver.send(ID, { _tag: "Knock", times: 1 });
      assert.strictEqual(soft._tag, "Waiting");
      const tried = yield* driver.send(ID, { _tag: "Knock", times: 3 });
      assert.deepStrictEqual(tried, { _tag: "Trying", tries: 1, until: 10 });
      yield* driver.run(ID);
      const knocked = yield* Effect.exit(driver.send(ID, { _tag: "Knock", times: 1 }));
      assert.include(String(Exit.isFailure(knocked) && knocked.cause), "open door");
    }),
  );

  it.effect("runs until the machine is final, waiting between asks that changed nothing", () =>
    Effect.gen(function* () {
      let asked = 0;
      const { driver } = setup(() =>
        Effect.suspend(() => (++asked < 3 ? Effect.fail("not yet") : open())),
      );
      yield* driver.start(ID, first);
      const running = yield* Effect.forkChild(driver.run(ID));
      yield* TestClock.adjust("999 millis");
      assert.strictEqual(asked, 1);
      yield* TestClock.adjust("1001 millis");
      const seen9 = yield* Fiber.join(running);
      assert.deepStrictEqual(seen9, opened);
      assert.strictEqual(asked, 3);
    }),
  );
});
