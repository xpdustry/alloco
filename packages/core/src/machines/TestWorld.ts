/**
 * Runs a machine's real driver and handlers against an outside that misbehaves. Every call to the
 * outside, every ask and every write of the state is a point where the adversary may choose
 * something else than "ok". `explore` runs every schedule with at most `faults` such choices,
 * checks what must hold after each call and step, and that the machine settles once the
 * adversary has stopped.
 */
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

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
   * before or after it applies, end the process right after it, or let the outside move first.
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
  /** What must hold while `state` is stored: a text when it does not. After every call and step. */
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
  /** Why two drivers never step the same machine at once. Without it, a second one may step in. */
  readonly exclusive?: string;
  readonly maxSteps?: number;
}

const ID = "it";
const CALL = ["ok", "lose-before", "lose-after", "crash", "power-cut"];
const ASK = ["ok", "answer-lost", "crash", "twice"];

const tagOf = (state: unknown) =>
  typeof state === "object" && state !== null && "_tag" in state ? String(state._tag) : "nothing";

/** The text to pass to `replay` as its choices. */
const shown = (choices: ReadonlyArray<Choice>) =>
  `[${choices.map(({ at, pick }) => `{ at: ${at}, pick: "${pick}" }`).join(", ")}]`;

const broke = (why: string, trace: ReadonlyArray<string>, choices: ReadonlyArray<Choice>) =>
  Effect.die(
    new Error(`${why}\nreplay: ${shown(choices)}\n${trace.map((line) => `  ${line}`).join("\n")}`),
  );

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
  /** The process has ended: nothing it still does reaches the outside. */
  dead: boolean;
  /** A second driver is stepping: it gets no third. */
  nested: boolean;
  /** While this file reads the disk for itself, the adversary does nothing. */
  quiet: boolean;
}

const pick = (run: Run<Machine.Untyped>, name: string, among: ReadonlyArray<string>) => {
  if (run.quiet) return "ok";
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
  readonly chaos: () => Readonly<Record<string, Effect.Effect<void>>>;
  /** Dies when what must hold does not. */
  readonly verify: (after: string) => Effect.Effect<void>;
  /** Shows `row` to readers. */
  readonly show: (row: Driver.Stored | undefined) => Effect.Effect<void>;
  readonly powerCut: () => Effect.Effect<void>;
}

/** The points of the outside: every call a fake makes, and what happens after the machine settled. */
const adversary = <M extends Machine.Untyped>(run: Run<M>, outside: Outside) => {
  const moves = () => Object.keys(outside.chaos());
  const move = (name: string) =>
    Effect.andThen(outside.chaos()[name] ?? Effect.void, outside.verify(name));
  /** Takes back what was written without a sync that succeeded, and ends everything that ran. */
  const powerCut = Effect.suspend(() =>
    outside.show(run.synced).pipe(Effect.andThen(outside.powerCut()), Effect.andThen(crash(run))),
  );
  const call = <A, E, R>(
    name: string,
    apply: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | Lost, R> =>
    Effect.suspend(() => {
      if (run.dead) return Effect.interrupt;
      const applied = Effect.tap(apply, () => outside.verify(name));
      const lost = Effect.fail(Lost.make({ call: name }));
      const chosen = pick(run, name, [...CALL, ...moves()]);
      const picked: Readonly<Record<string, Effect.Effect<A, E | Lost, R>>> = {
        "lose-before": lost,
        "lose-after": Effect.andThen(applied, lost),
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
): Driver.Storage<Lost> => ({
  read: () =>
    Effect.suspend(() =>
      pick(run, "store.read", ["ok", "lose"]) === "ok"
        ? Effect.succeed(
            Option.map(Option.fromNullishOr(run.visible), (row) => ({
              ...row,
              durable: run.quiet || row === run.synced,
            })),
          )
        : Effect.fail(Lost.make({ call: "store.read" })),
    ),
  write: (_, expected, next) =>
    Effect.suspend(() => {
      const lost = Effect.fail(Lost.make({ call: "store.write" }));
      const chosen = pick(run, "store.write", ["ok", "lose-before", "lose-after", "sync-failed"]);
      if (chosen === "lose-before") return lost;
      if ((run.visible?.revision ?? null) !== expected) return Effect.succeed(false);
      // A sync that failed leaves the write visible. No later sync brings it back.
      if (chosen === "sync-failed") return Effect.andThen(show(next), lost);
      return show(next).pipe(
        Effect.andThen(sync),
        Effect.andThen(chosen === "ok" ? Effect.succeed(true) : lost),
      );
    }),
});

/** A handler behind the adversary: its answer may be lost, it may run twice, or beside another driver. */
const asking =
  <E, R>(
    run: Run<Machine.Untyped>,
    name: string,
    handler: Driver.Handler<E, R>,
    other: Effect.Effect<void, never, R> | undefined,
  ): Driver.Handler<E | Lost, R> =>
  (state, ticket) =>
    Effect.suspend(() => {
      const once = handler(state, ticket);
      const others = other === undefined || run.nested ? [] : ["other-driver"];
      switch (pick(run, `ask ${name}`, [...ASK, ...others])) {
        case "answer-lost":
          return Effect.andThen(once, Effect.fail(Lost.make({ call: `ask ${name}` })));
        case "crash":
          return Effect.andThen(once, crash(run));
        case "twice":
          return Effect.andThen(once, handler(state, ticket));
        case "other-driver":
          run.nested = true;
          return (other ?? Effect.void).pipe(
            Effect.tap(() => Effect.sync(() => (run.nested = false))),
            Effect.andThen(once),
          );
        default:
          return once;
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
    dead: false,
    nested: false,
    quiet: false,
  };
  const broken = (why: string) => broke(why, run.trace, choices);
  const show: Outside["show"] = Effect.fnUntraced(function* (row) {
    run.visible = row;
    run.quiet = true;
    run.state = row === undefined ? undefined : yield* Effect.orDie(typed.read(ID));
    run.quiet = false;
  });
  const verify = (after: string) =>
    Effect.suspend(() => {
      const wrong = run.state === undefined ? undefined : world.check(run.state);
      return wrong === undefined
        ? Effect.void
        : broken(`${wrong}, after ${after} in ${tagOf(run.state)}`);
    });
  const { call, sync, afterwards } = adversary(run, {
    chaos: () => world.chaos ?? {},
    verify,
    show,
    powerCut: () => world.powerCut ?? Effect.void,
  });

  // Every run starts at the same time, or one run's waits would be the next one's deadlines.
  yield* TestClock.setTime(0);
  const world: World<M, E, R> = yield* options.world({
    call,
    read: Effect.sync(() => (run.visible === run.synced ? run.state : undefined)),
    peek: () => run.state,
  });
  const held = Driver.store(storageOf(run, show, sync));
  /** Reads and signals with their types. It never steps: the handlers below do. */
  const typed: Driver.Driver<M, unknown> = Driver.make(machine, {
    store: held,
    holder: 1,
    work: world.work,
  });
  // oxlint-disable-next-line typescript/consistent-type-assertions -- the handlers of the world by the name of their state, to put each behind the adversary: `World` has checked what they take and give.
  const handlers = world.work as unknown as Readonly<Record<string, Driver.Handler<E, R>>>;
  const second = Effect.suspend(() => Effect.asVoid(Effect.exit(driver.step(ID))));
  const driver: ReturnType<typeof Driver.untyped<E | Lost, R>> = Driver.untyped(
    machine,
    held,
    1,
    Object.fromEntries(
      Object.entries(handlers).map(([name, handler]) => [
        name,
        asking(run, name, handler, options.exclusive === undefined ? second : undefined),
      ]),
    ),
  );

  const first = yield* Effect.orDie(
    machine.encode({ ...world.initial, _tag: machine.table.initial }),
  );
  yield* show({ revision: 0, holder: 1, state: first });
  run.synced = run.visible;
  yield* verify("the start");

  /** What a step leaves to do: `true` once the machine has settled. */
  const after = Effect.fnUntraced(function* (
    exit: Exit.Exit<Driver.Step<Machine.Tagged>, Driver.Stopped>,
  ) {
    if (run.dead) {
      run.dead = false;
      run.trace.push("the process starts again");
      yield* world.crashed ?? Effect.void;
      yield* verify("the crash");
      return false;
    }
    if (Exit.isFailure(exit)) {
      const stopped = Cause.findErrorOption(exit.cause);
      if (Option.isSome(stopped) && stopped.value.reason === "store") return false;
      return yield* broken(Cause.pretty(exit.cause));
    }
    const done = exit.value;
    run.trace.push(done._tag === "Late" ? `late ${done.event}` : `${done._tag} ${done.state._tag}`);
    yield* verify("a step");
    if (done._tag === "Stayed") yield* TestClock.adjust(done.again);
    if (done._tag !== "Final" && done._tag !== "Waiting") return false;
    const state = run.state;
    if (state === undefined) return yield* broken("the state is gone");
    const signal = done._tag === "Waiting" ? world.nudge?.(state) : undefined;
    if (signal !== undefined) {
      run.trace.push(`nudge ${tagOf(signal)}`);
      yield* Effect.exit(typed.send(ID, signal));
      return false;
    }
    yield* afterwards;
    const wrong = world.settled?.(state);
    return wrong === undefined ? true : yield* broken(wrong);
  });

  for (let steps = 0; steps < (options.maxSteps ?? 200); steps++) {
    const exit = yield* Effect.exit(driver.step(ID));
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
    for (const [at, among] of points.entries()) {
      if (at < from) continue;
      for (const pick of among.slice(1)) pending.push([...choices, { at, pick }]);
    }
  }
  return runs;
});
