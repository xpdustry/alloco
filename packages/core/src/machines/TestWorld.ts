/**
 * Runs a machine's real driver and handlers against an outside that misbehaves, from no record at
 * all. Every call to the outside, every ask and every write of the record is a point where the
 * adversary may choose something else than "ok". `explore` runs every schedule with at most
 * `faults` such choices, checks what must hold after each call and step, and that the machine
 * settles once the adversary has stopped.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as Attached from "../fibers/Attached.ts";
import * as Driver from "./Driver.ts";
import type * as Machine from "./Machine.ts";

/** The outside did not answer. The call may or may not have applied. */
export class Lost extends Schema.TaggedError<Lost>()("Lost", { call: Schema.String }) {
  override get message() {
    return `${this.call} did not answer`;
  }
}

export interface Adversary<M extends Machine.Untyped> {
  /**
   * A fake calls this around everything it does for a handler. The adversary may lose the call
   * before or after it applies, apply it later, end the process right after it, or let the
   * outside move first.
   */
  readonly call: <A, E, R>(
    name: string,
    apply: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | Lost, R>;
  /** The state as the driver gives it to a reader: none while a power cut could take it back. */
  readonly read: Effect.Effect<Machine.State<M> | undefined>;
  /** The state as it shows, durable or not. */
  readonly peek: () => Machine.State<M> | undefined;
}

export interface World<M extends Machine.Untyped, E, R> {
  readonly initial: Machine.Initial<M>;
  readonly work: Driver.Work<M, E, R>;
  /** What the outside does on its own, before any call or sync of the state. */
  readonly chaos?: Readonly<Record<string, Effect.Effect<void>>>;
  /** What a person or the outside may send at any time, also while a question is out. */
  readonly signals?: ReadonlyArray<Machine.Signal<M>>;
  /**
   * What must hold while `state` is stored: a text when it does not. After every call and step.
   * The first text ends the run, also when a handler repairs what it saw.
   */
  readonly check: (state: Machine.State<M>) => string | undefined;
  /** What a crash of the process takes with it, such as its locks. */
  readonly crashed?: Effect.Effect<void>;
  /** What a power cut takes besides: everything that ran. */
  readonly powerCut?: Effect.Effect<void>;
  /** The signal a person sends to a machine that waits. */
  readonly nudge?: (state: Machine.State<M>) => Machine.Signal<M> | undefined;
  /** What must hold where the machine settled: a text when it does not. */
  readonly settled?: (state: Machine.State<M>) => string | undefined;
}

export interface Choice {
  readonly at: number;
  readonly pick: string;
}

interface Options<M extends Machine.Untyped, E, R> {
  readonly world: (adversary: Adversary<M>) => Effect.Effect<World<M, E, R>>;
  /** How many times the adversary may choose something else than "ok" in one run. */
  readonly faults: number;
  /**
   * Why no second driver ever steps the machine. Without it, one of the same epoch or of a
   * higher one may take the record while a question is out.
   */
  readonly exclusive?: string;
  /** `run`: the driver goes on by itself until it is blocked, as a command does. */
  readonly through?: "step" | "run";
  readonly maxSteps?: number;
  /**
   * One part of the schedules, for an exploration too long for one test: those whose first fault
   * is at a point that leaves `index` when divided by `of`. Every part runs the one without faults.
   */
  readonly part?: { readonly index: number; readonly of: number };
}

const ID = "it";
const CALL = ["ok", "lose-before", "lose-after", "late", "crash", "power-cut"];
const ASK = ["ok", "answer-lost", "crash", "twice"];
const RIVALS = ["equal-holder", "higher-holder"];

const tagOf = (state: unknown) =>
  typeof state === "object" && state !== null && "_tag" in state ? String(state._tag) : "nothing";

/** The text to pass to `replay` as its choices. */
const shown = (choices: ReadonlyArray<Choice>) =>
  `[${choices.map(({ at, pick }) => `{ at: ${at}, pick: "${pick}" }`).join(", ")}]`;

type Stepper<R> = Effect.Success<ReturnType<typeof Driver.untyped<unknown, R>>>;

/** What one run has seen and chosen so far. */
interface Run<M extends Machine.Untyped> {
  readonly choices: ReadonlyArray<Choice>;
  /** The options of every point passed, in order. */
  readonly points: Array<ReadonlyArray<string>>;
  readonly trace: Array<string>;
  /** What readers see, what a power cut leaves, and what they see once decoded. */
  visible: Driver.Stored | undefined;
  synced: Driver.Stored | undefined;
  state: Machine.State<M> | undefined;
  /** The first thing that did not hold. It is kept here, where no handler can catch it. */
  wrong: string | undefined;
  /** Calls that did not answer and have not applied yet. */
  late: Array<{ readonly name: string; readonly land: Effect.Effect<void> }>;
  /** The process has ended: nothing it still does reaches the outside. */
  dead: boolean;
  /** A second driver is stepping: it gets no third. */
  nested: boolean;
  /**
   * Who reads the disk besides the driver that steps, without a point for the adversary. `decode`
   * is this file, which wants the state whatever a power cut would leave. `read` is someone of
   * the world, who gets what the real driver gives a reader.
   */
  quiet: "decode" | "read" | undefined;
}

const pick = (run: Run<Machine.Untyped>, name: string, among: ReadonlyArray<string>) => {
  if (run.quiet !== undefined) return "ok";
  const at = run.points.length;
  run.points.push(among);
  const chosen = run.choices.find((choice) => choice.at === at)?.pick ?? "ok";
  if (chosen !== "ok") run.trace.push(`${at} ${name}: ${chosen}`);
  return chosen;
};

const crash = (run: Run<Machine.Untyped>) =>
  Effect.suspend(() => {
    run.dead = true;
    return Effect.interrupt;
  });

interface Outside {
  /** What the outside may do on its own, signals among it. */
  readonly moves: () => Readonly<Record<string, Effect.Effect<void>>>;
  /** Notes what does not hold. */
  readonly verify: (after: string) => Effect.Effect<void>;
  /** Notes an assertion that threw: a handler would take it for no answer. */
  readonly noting: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** Shows `row` to readers. */
  readonly show: (row: Driver.Stored | undefined) => Effect.Effect<void>;
  readonly powerCut: () => Effect.Effect<void>;
}

/** The points of the outside: every call a fake makes, and what happens after the machine settled. */
const adversary = <M extends Machine.Untyped>(run: Run<M>, outside: Outside) => {
  const landing = (name: string) => `land ${name}`;
  const moves = () => [
    ...Object.keys(outside.moves()),
    ...run.late.map(({ name }) => landing(name)),
  ];
  const move = (chosen: string) =>
    Effect.suspend(() => {
      const at = run.late.findIndex(({ name }) => landing(name) === chosen);
      const [late] = at === -1 ? [] : run.late.splice(at, 1);
      const moving = late?.land ?? outside.moves()[chosen] ?? Effect.void;
      return Effect.andThen(outside.noting(moving), outside.verify(chosen));
    });
  /** Takes back what was written without a sync that succeeded, and ends everything that ran. */
  const powerCut = Effect.suspend(() => {
    run.late.length = 0;
    return outside
      .show(run.synced)
      .pipe(Effect.andThen(outside.powerCut()), Effect.andThen(crash(run)));
  });
  const call = <A, E, R>(
    name: string,
    apply: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | Lost, R> =>
    Effect.suspend(() => {
      if (run.dead) return Effect.interrupt;
      const applied = Effect.tap(outside.noting(apply), () => outside.verify(name));
      const lost = Effect.fail(Lost.make({ call: name }));
      const chosen = pick(run, name, [...CALL, ...moves()]);
      const picked: Readonly<Record<string, Effect.Effect<A, E | Lost, R>>> = {
        "lose-before": lost,
        "lose-after": Effect.andThen(applied, lost),
        // The caller has given up on it by the time it applies.
        late: Effect.flatMap(Effect.context<R>(), (context) => {
          run.late.push({ name, land: Effect.ignore(Effect.provide(applied, context)) });
          return lost;
        }),
        crash: Effect.andThen(applied, crash(run)),
        "power-cut": Effect.andThen(applied, powerCut),
      };
      if (chosen === "ok") return applied;
      return picked[chosen] ?? Effect.andThen(move(chosen), call(name, apply));
    });
  /** A write is visible first. Until its sync succeeds, the outside may act on it and lose it. */
  const sync: Effect.Effect<void> = Effect.suspend(() => {
    const chosen = pick(run, "store.sync", ["ok", "power-cut", ...moves()]);
    if (chosen === "ok") return Effect.sync(() => void (run.synced = run.visible));
    return chosen === "power-cut" ? powerCut : Effect.andThen(move(chosen), sync);
  });
  /** The outside goes on after the machine has settled. */
  const afterwards: Effect.Effect<void> = Effect.suspend(() => {
    const chosen = pick(run, "afterwards", ["ok", ...moves()]);
    return chosen === "ok" ? Effect.void : Effect.andThen(move(chosen), afterwards);
  });
  return { call, sync, afterwards };
};

const storageOf = (
  run: Run<Machine.Untyped>,
  show: Outside["show"],
  sync: Effect.Effect<void>,
): Driver.Storage<Lost> => {
  const write = (expected: string | null, next: Driver.Stored) =>
    Effect.suspend(() => {
      if (run.dead) return Effect.interrupt;
      const lost = Effect.fail(Lost.make({ call: "store.write" }));
      const chosen = pick(run, "store.write", ["ok", "lose-before", "lose-after", "sync-failed"]);
      if (chosen === "lose-before") return lost;
      if ((run.visible?.write ?? null) !== expected) return Effect.succeed(false);
      // A sync that failed leaves the write visible. No later sync brings it back.
      if (chosen === "sync-failed") return Effect.andThen(show(next), lost);
      return show(next).pipe(
        Effect.andThen(sync),
        Effect.andThen(chosen === "ok" ? Effect.succeed(true) : lost),
      );
    });
  return {
    read: () =>
      Effect.suspend(() => {
        // A handler that ended with its process is no answer to act on: the driver ends here.
        if (run.dead && run.quiet === undefined) return Effect.interrupt;
        return pick(run, "store.read", ["ok", "lose"]) === "ok"
          ? Effect.succeed(
              Option.map(Option.fromNullishOr(run.visible), (row) => ({
                ...row,
                durable: run.quiet === "decode" || row === run.synced,
              })),
            )
          : Effect.fail(Lost.make({ call: "store.read" }));
      }),
    apply: ({ expected, next }) => write(expected, next),
    confirm: (_, record) => write(record.write, { ...record }),
  };
};

/** A handler behind the adversary: its answer may be lost, it may run twice, or another driver may take the record first. */
const asking =
  <E, R>(
    run: Run<Machine.Untyped>,
    name: string,
    handler: Driver.Handler<E, R>,
    noting: Outside["noting"],
    rival: ((which: string) => Effect.Effect<void, never, R>) | undefined,
  ): Driver.Handler<E | Lost, R> =>
  (state, ticket) =>
    Effect.suspend(() => {
      const once = noting(Effect.suspend(() => handler(state, ticket)));
      const rivals = rival === undefined || run.nested ? [] : RIVALS;
      const chosen = pick(run, `ask ${name}`, [...ASK, ...rivals]);
      switch (chosen) {
        case "answer-lost":
          return Effect.andThen(once, Effect.fail(Lost.make({ call: `ask ${name}` })));
        case "crash":
          return Effect.andThen(once, crash(run));
        case "twice":
          return Effect.andThen(once, once);
        case "ok":
          return once;
        default:
          run.nested = true;
          return (rival?.(chosen) ?? Effect.void).pipe(
            Effect.tap(() => Effect.sync(() => (run.nested = false))),
            Effect.andThen(once),
          );
      }
    });

/** One run with `choices`. Returns the options of every point it passed, for `explore` to vary. */
export const replay = Effect.fn("TestWorld.replay")(function* <M extends Machine.Untyped, E, R>(
  machine: M,
  options: Options<M, E, R>,
  choices: ReadonlyArray<Choice>,
): Effect.fn.Return<ReadonlyArray<ReadonlyArray<string>>, never, R> {
  const run: Run<M> = {
    choices,
    points: [],
    trace: [],
    visible: undefined,
    synced: undefined,
    state: undefined,
    wrong: undefined,
    late: [],
    dead: false,
    nested: false,
    quiet: undefined,
  };
  const broken = (why: string) =>
    Effect.die(
      new Error(
        `${why}\nreplay: ${shown(choices)}\n${run.trace.map((line) => `  ${line}`).join("\n")}`,
      ),
    );
  /** Reads as `who` does, with no point for the adversary. */
  const quietly = <A, E2>(who: "decode" | "read", reading: Effect.Effect<A, E2>) =>
    Effect.suspend(() => {
      const before = run.quiet;
      run.quiet = who;
      return Effect.ensuring(
        reading,
        Effect.sync(() => (run.quiet = before)),
      );
    });
  const show: Outside["show"] = Effect.fnUntraced(function* (row) {
    run.visible = row;
    run.state =
      row === undefined ? undefined : yield* quietly("decode", Effect.orDie(reader.read(ID)));
  });
  const noting: Outside["noting"] = (effect) =>
    Effect.onError(effect, (cause) =>
      Effect.sync(() => {
        if (Cause.hasDies(cause)) run.wrong ??= Cause.pretty(cause);
      }),
    );
  /** What another driver or a signal ended with. Only a stop of the driver is no surprise. */
  const nested = <A, R2>(what: string, work: Effect.Effect<A, Driver.Stopped, R2>) =>
    Effect.map(Effect.exit(work), (exit) => {
      if (Exit.isFailure(exit) && Cause.hasDies(exit.cause)) {
        run.wrong ??= `${what}: ${Cause.pretty(exit.cause)}`;
      }
    });
  /** What `check` says. A check that throws says so too: a handler would take the throw for no answer. */
  const checked = (state: Machine.State<M>) => {
    try {
      return world.check(state);
    } catch (thrown) {
      return String(thrown);
    }
  };
  const verify = (after: string) =>
    Effect.sync(() => {
      const wrong = run.state === undefined ? undefined : checked(run.state);
      if (wrong !== undefined) run.wrong ??= `${wrong}, after ${after} in ${tagOf(run.state)}`;
    });
  const sent = (signal: Machine.Tagged) =>
    Effect.suspend(() => nested(`send ${signal._tag}`, drivers.now.send(ID, signal)));
  const { call, sync, afterwards } = adversary(run, {
    moves: () => ({
      ...world.chaos,
      ...Object.fromEntries(
        (world.signals ?? []).map((signal) => [`send ${signal._tag}`, sent(signal)]),
      ),
    }),
    verify,
    noting,
    show,
    powerCut: () => world.powerCut ?? Effect.void,
  });

  // Every run starts at the same time, or one run's waits would be the next one's deadlines.
  yield* TestClock.setTime(0);
  const world: World<M, E, R> = yield* options.world({
    call,
    // What the real driver gives a reader: nothing while a power cut could take the record back.
    read: quietly(
      "read",
      Effect.suspend(() => Effect.orElseSucceed(reader.read(ID), () => undefined)),
    ),
    peek: () => run.state,
  });
  const held = Driver.store(storageOf(run, show, sync));
  /** Decodes what is stored, for the checks. It reads whoever owns the record, and never steps. */
  const reader: Driver.Driver<M, unknown> = yield* Driver.make(machine, {
    store: held,
    holder: Number.MAX_SAFE_INTEGER,
    work: world.work,
  });
  // oxlint-disable-next-line typescript/consistent-type-assertions -- the handlers of the world by the name of their state, to put each behind the adversary: `World` has checked what they take and give.
  const handlers = world.work as unknown as Readonly<Record<string, Driver.Handler<E, R>>>;
  /** A driver as a process makes it when it starts: nothing of the one before is left in it. */
  const drive = (epoch: number): Effect.Effect<Stepper<R>> =>
    Driver.untyped(
      machine,
      held,
      epoch,
      Object.fromEntries(
        Object.entries(handlers).map(([name, handler]) => [
          name,
          asking(run, name, handler, noting, options.exclusive === undefined ? rival : undefined),
        ]),
      ),
    );
  /** Another driver takes the record and steps once. The one that was stepping finds out later. */
  const rival = Effect.fnUntraced(function* (which: string) {
    drivers.epoch += which === "higher-holder" ? 1 : 0;
    drivers.next = yield* drive(drivers.epoch);
    yield* nested(which, drivers.next.step(ID));
  });
  const drivers: { epoch: number; now: Stepper<R>; next: Stepper<R> | undefined } = {
    epoch: 1,
    now: yield* drive(1),
    next: undefined,
  };

  /** What a step leaves to do: `true` once the machine has settled. */
  const after = Effect.fnUntraced(function* (
    exit: Exit.Exit<Driver.Step<Machine.Tagged>, Driver.Stopped>,
  ) {
    if (run.wrong !== undefined) return yield* broken(run.wrong);
    if (run.dead) {
      run.dead = false;
      run.trace.push("the process starts again");
      drivers.now = yield* drive(drivers.epoch);
      drivers.next = undefined;
      yield* world.crashed ?? Effect.void;
      yield* verify("the crash");
      return false;
    }
    if (Exit.isFailure(exit)) {
      const reason = Option.getOrUndefined(Cause.findErrorOption(exit.cause))?.reason;
      if (reason === "superseded" && drivers.next !== undefined) {
        run.trace.push("the driver that took the record goes on");
        drivers.now = drivers.next;
        drivers.next = undefined;
        return false;
      }
      return reason === "store" ? false : yield* broken(Cause.pretty(exit.cause));
    }
    const done = exit.value;
    run.trace.push(done._tag === "Late" ? `late ${done.event}` : `${done._tag} ${done.state._tag}`);
    yield* verify("a step");
    if (done._tag === "Early") {
      const now = yield* Clock.currentTimeMillis;
      yield* TestClock.adjust(done.until - now);
    }
    if (done._tag !== "Final" && done._tag !== "Waiting") return false;
    const state = run.state;
    if (state === undefined) return yield* broken("the state is gone");
    const signal = done._tag === "Waiting" ? world.nudge?.(state) : undefined;
    if (signal !== undefined) {
      run.trace.push(`nudge ${tagOf(signal)}`);
      yield* sent(signal);
      return false;
    }
    yield* afterwards;
    const wrong = run.wrong ?? (run.state === undefined ? undefined : world.settled?.(run.state));
    return wrong === undefined ? true : yield* broken(wrong);
  });

  /** Lets `work` go on by itself, with the clock moving while it rests between two looks. */
  const alone = <A>(work: Effect.Effect<A, Driver.Stopped, R>) =>
    Attached.during(
      work,
      Effect.fnUntraced(function* (fiber) {
        for (let rounds = 0; fiber.pollUnsafe() === undefined && rounds < 10_000; rounds++) {
          yield* Effect.yieldNow;
          if (rounds % 8 === 7) yield* TestClock.adjust("1 second");
        }
        return yield* Fiber.join(fiber);
      }),
    );
  const advance = (
    driver: Stepper<R>,
  ): Effect.Effect<Driver.Step<Machine.Tagged>, Driver.Stopped, R> =>
    options.through === "run" ? alone(driver.runUntilBlocked(ID)) : driver.step(ID);

  for (let steps = 0; steps < (options.maxSteps ?? 200); steps++) {
    const driver = drivers.now;
    // The record is made by the driver, through the same storage: a start can go wrong as a step can.
    const exit = yield* Effect.exit(
      run.visible === undefined
        ? Effect.andThen(driver.start(ID, world.initial), advance(driver))
        : advance(driver),
    );
    if (yield* after(exit)) return run.points;
  }
  return yield* broken("the machine did not settle");
});

/** Every schedule with at most `faults` choices other than "ok". Dies on the first that breaks. */
export const explore = Effect.fn("TestWorld.explore")(function* <M extends Machine.Untyped, E, R>(
  machine: M,
  options: Options<M, E, R>,
) {
  const pending: Array<ReadonlyArray<Choice>> = [[]];
  let runs = 0;
  for (let choices = pending.pop(); choices !== undefined; choices = pending.pop()) {
    const points = yield* replay(machine, options, choices);
    runs += 1;
    if (choices.length >= options.faults) continue;
    const from = (choices.at(-1)?.at ?? -1) + 1;
    const { part } = options;
    for (const [at, among] of points.entries()) {
      if (at < from) continue;
      if (choices.length === 0 && part !== undefined && at % part.of !== part.index) continue;
      for (const pick of among.slice(1)) pending.push([...choices, { at, pick }]);
    }
  }
  return runs;
});
