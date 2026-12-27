import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import type * as Driver from "./Driver.ts";
import * as Machine from "./Machine.ts";
import { Latch, restore } from "./TestMachines.ts";
import * as TestWorld from "./TestWorld.ts";

type Restore = ReturnType<typeof restore>;
type Volume = "original" | "partial" | "restored";

const LOCKED = "the operation holds the volume's lock";

const older = (ticket: Driver.Ticket, than: Driver.Ticket | undefined) =>
  than !== undefined &&
  (ticket.holder < than.holder ||
    (ticket.holder === than.holder && ticket.revision < than.revision));

/**
 * A volume, and the archive in scratch space that a crash loses. A `careless` handler takes a call
 * that did not answer for one that changed nothing. A `stubborn` one cannot fetch twice. A
 * `fenced` volume refuses a write under a lower ticket than it has seen.
 */
const world =
  (handlers: "careful" | "careless" | "stubborn", fenced = false) =>
  ({ call }: TestWorld.Adversary<Restore>) =>
    Effect.sync((): TestWorld.World<Restore, TestWorld.Lost | string, never> => {
      let volume: Volume = "original";
      let scratch = false;
      let highest: Driver.Ticket | undefined;
      const set = (ticket: Driver.Ticket, to: Volume) =>
        Effect.suspend(() => {
          if (fenced && older(ticket, highest)) return Effect.fail("a newer ticket was here");
          highest = ticket;
          volume = to;
          return Effect.void;
        });
      const fetch = Effect.suspend(() => {
        if (scratch && handlers === "stubborn") return Effect.fail("the archive is there already");
        scratch = true;
        return Effect.void;
      });
      const refused = { _tag: "Refused", mutated: false } as const;
      const extract = Effect.fnUntraced(function* (ticket: Driver.Ticket) {
        if (!scratch) return refused;
        yield* call("volume.begin", set(ticket, "partial"));
        yield* call("volume.finish", set(ticket, "restored"));
        return { _tag: "Written" } as const;
      });
      const seen = Effect.sync(() => volume);
      return {
        initial: {},
        work: {
          Fetching: () => Effect.as(call("scratch.fetch", fetch), { _tag: "Fetched" } as const),
          Writing: (_, ticket) =>
            handlers === "careless"
              ? Effect.orElseSucceed(extract(ticket), () => refused)
              : extract(ticket),
          Looking: () =>
            Effect.map(call("volume.read", seen), (found) =>
              found === "restored" ? ({ _tag: "Whole" } as const) : ({ _tag: "Partial" } as const),
            ),
        },
        signals: [{ _tag: "Retry" }],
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

/** The point of the write that leaves the volume partial: the second call to the outside. */
const beginOf = (through: "step" | "run") =>
  Effect.map(
    TestWorld.replay(
      trusting,
      { world: world("careful"), faults: 0, exclusive: LOCKED, through },
      [],
    ),
    (points) => points.flatMap((among, at) => (among.includes("late") ? [at] : []))[1] ?? -1,
  );
const begin = beginOf("step");

const write = Machine.question("write", { Written: {} });
const look = Machine.question("look", { Clean: {}, Dirty: {} });
const over = { stay: "it is over" } as const;

/** After a write without an answer it looks once, and takes a clean volume for one that stays so. */
const Hasty = Machine.define({
  id: "Hasty",
  initial: "Writing",
  states: {
    Writing: { data: {}, about: "the volume is written", asks: write },
    Looking: { data: {}, about: "the write may have happened", asks: look },
    Clean: { data: {}, about: "the volume was not written", final: true },
    Dirty: { data: {}, about: "the volume was written", final: true },
  },
  signals: {},
  on: {
    Writing: { Written: { to: "Dirty" }, Unknown: { to: "Looking" } },
    Looking: { Clean: { to: "Clean" }, Dirty: { to: "Dirty" }, Unknown: over },
    Clean: {},
    Dirty: {},
  },
});

/** A volume. When it is `fenced`, a look closes it to every write asked before the look. */
const hasty =
  (fenced: boolean) =>
  ({ call }: TestWorld.Adversary<typeof Hasty>) =>
    Effect.sync((): TestWorld.World<typeof Hasty, TestWorld.Lost | string, never> => {
      let written = false;
      let closed: Driver.Ticket | undefined;
      return {
        initial: {},
        work: {
          Writing: (_, ticket) =>
            call(
              "volume.write",
              Effect.suspend(() => {
                if (fenced && older(ticket, closed)) return Effect.fail("the volume is closed");
                written = true;
                return Effect.succeed({ _tag: "Written" } as const);
              }),
            ),
          Looking: (_, ticket) =>
            call(
              "volume.look",
              Effect.sync(() => {
                closed = ticket;
                return written ? ({ _tag: "Dirty" } as const) : ({ _tag: "Clean" } as const);
              }),
            ),
        },
        check: (state) => (state._tag === "Clean" && written ? "written after all" : undefined),
      };
    });

/**
 * A door that stands open for a moment while it is tried, which nobody may see. The check says
 * so with a text, or `throws` as an assertion does.
 */
const ajar =
  (throws: boolean) =>
  ({ call }: TestWorld.Adversary<typeof Latch>) =>
    Effect.sync((): TestWorld.World<typeof Latch, TestWorld.Lost, never> => {
      let exposed = false;
      return {
        initial: { tries: 0, until: 3_600_000 },
        work: {
          Trying: () =>
            call(
              "door.try",
              Effect.sync(() => void (exposed = true)),
            ).pipe(
              Effect.ensuring(Effect.sync(() => void (exposed = false))),
              Effect.as({ _tag: "Open" } as const),
            ),
        },
        check: () => {
          if (exposed && throws) assert.fail("the door stood open");
          return exposed ? "the door stood open" : undefined;
        },
      };
    });

/** Someone walks through the door as soon as they read that it is open. */
const walker =
  (reads: "what the driver gives a reader" | "what shows") =>
  ({ call, read, peek }: TestWorld.Adversary<typeof Latch>) =>
    Effect.sync((): TestWorld.World<typeof Latch, TestWorld.Lost, never> => {
      let walked = false;
      const seen = reads === "what shows" ? Effect.sync(peek) : read;
      return {
        initial: { tries: 0, until: 3_600_000 },
        work: { Trying: () => Effect.as(call("door.try", Effect.void), { _tag: "Open" } as const) },
        chaos: {
          "someone comes to the door": Effect.map(seen, (state) => {
            if (state?._tag === "Opened") walked = true;
          }),
        },
        check: (state) =>
          walked && state._tag !== "Opened" ? "walked through a door that is not open" : undefined,
      };
    });

describe("TestWorld", () => {
  it.effect("finds nothing wrong with a restore that asks the volume, not the attempt", () =>
    Effect.gen(function* () {
      const options = { world: world("careful"), faults: 2, exclusive: LOCKED };
      yield* TestWorld.explore(asking, options);
    }),
  );

  it.effect("finds two drivers writing one volume, unless the volume compares their tickets", () =>
    Effect.gen(function* () {
      const broken = yield* found(
        TestWorld.explore(asking, { world: world("careful"), faults: 1 }),
      );
      assert.include(broken, "called restored, partial");
      assert.include(broken, "ask Writing: higher-holder");
      yield* TestWorld.explore(asking, { world: world("careful", true), faults: 2 });
    }),
  );

  it.effect("finds the restore that takes one attempt's word for the whole operation", () =>
    Effect.gen(function* () {
      const options = { world: world("careful"), faults: 1, exclusive: LOCKED };
      const explored = yield* found(TestWorld.explore(trusting, options));
      assert.include(explored, "given back");
      const at = yield* begin;
      const replayed = yield* found(TestWorld.replay(trusting, options, [{ at, pick: "crash" }]));
      assert.include(replayed, "given back partial");
      assert.include(replayed, `replay: [{ at: ${at}, pick: "crash" }]`);
      assert.include(replayed, "the process starts again");
      const lost = yield* found(TestWorld.explore(restore(true, true), options));
      assert.include(lost, "loses the fact touched");
    }),
  );

  it.effect("finds the handler that takes a call without an answer for a no", () =>
    Effect.gen(function* () {
      const lose = [{ at: yield* begin, pick: "lose-after" }];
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

  it.effect("finds what did not hold for a moment, also when the handler repairs it", () =>
    Effect.gen(function* () {
      const options = { faults: 0, exclusive: LOCKED };
      const said = yield* found(TestWorld.explore(Latch, { ...options, world: ajar(false) }));
      assert.include(said, "the door stood open, after door.try in Trying");
      const thrown = yield* found(TestWorld.explore(Latch, { ...options, world: ajar(true) }));
      assert.include(thrown, "the door stood open, after door.try in Trying");
    }),
  );

  it.effect("finds the act that applies after its state gave up on it, unless it is fenced", () =>
    Effect.gen(function* () {
      const options = { faults: 2, exclusive: LOCKED };
      const broken = yield* found(TestWorld.explore(Hasty, { ...options, world: hasty(false) }));
      assert.include(broken, "written after all, after volume.write in Clean");
      assert.include(broken, "afterwards: land volume.write");
      yield* TestWorld.explore(Hasty, { ...options, world: hasty(true) });
    }),
  );

  it.effect("finds a signal that the table calls impossible, sent after the machine ended", () =>
    Effect.gen(function* () {
      const options = { faults: 1, exclusive: LOCKED };
      const knocking = ({ call }: TestWorld.Adversary<typeof Latch>) =>
        Effect.sync((): TestWorld.World<typeof Latch, TestWorld.Lost, never> => ({
          initial: { tries: 0, until: 3_600_000 },
          work: {
            Trying: () => Effect.as(call("door.try", Effect.void), { _tag: "Open" } as const),
          },
          signals: [{ _tag: "Knock", times: 1 }],
          check: () => undefined,
        }));
      const broken = yield* found(TestWorld.explore(Latch, { ...options, world: knocking }));
      assert.include(broken, "send Knock");
      assert.include(broken, "nobody knocks on an open door");
    }),
  );

  it.effect("finds the reader that acts on a record a power cut takes back", () =>
    Effect.gen(function* () {
      const options = { faults: 2, exclusive: LOCKED };
      yield* TestWorld.explore(Latch, {
        ...options,
        world: walker("what the driver gives a reader"),
      });
      const broken = yield* found(
        TestWorld.explore(Latch, { ...options, world: walker("what shows") }),
      );
      assert.include(broken, "walked through a door that is not open");
      assert.include(broken, "power-cut");
    }),
  );

  it.effect("holds when the driver runs by itself, and finds the same restore that does not", () =>
    Effect.gen(function* () {
      const options = {
        world: world("careful"),
        faults: 1,
        exclusive: LOCKED,
        through: "run",
      } as const;
      const at = yield* beginOf("run");
      for (const pick of ["crash", "lose-after", "power-cut", "late"]) {
        yield* TestWorld.replay(asking, options, [{ at, pick }]);
      }
      const broken = yield* found(TestWorld.replay(trusting, options, [{ at, pick: "crash" }]));
      assert.include(broken, "given back partial");
    }),
  );
});
