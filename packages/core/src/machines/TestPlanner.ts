/**
 * Checks a machine's table without running anything outside it. With the library's checker: every
 * state can be reached, every branch of every cell is taken, no move builds data its state
 * refuses or loses a fact. And from the table itself: no state is a trap.
 */
import * as TypeonceEffectMachineTesting from "@typeonce/effect-machine/testing";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Machine from "./Machine.ts";

interface Report {
  readonly findings: ReadonlyArray<{
    readonly law: string;
    readonly message: string;
    readonly replay?: { readonly events: ReadonlyArray<Machine.Tagged> };
  }>;
  readonly stats: { readonly states: number; readonly branches: { readonly total: number } };
}

interface Checker {
  readonly check: (machine: object, options: object) => Effect.Effect<Report, Error>;
}

// oxlint-disable-next-line typescript/consistent-type-assertions -- the checker is typed by the states and events of a machine written by hand: a table built at runtime has none to give it.
const library = TypeonceEffectMachineTesting.MachineTest as unknown as Checker;

/** The states from which no move leads to a final or a waiting state. */
const traps = (machine: Machine.Untyped) => {
  const { states, transitions } = Machine.describe(machine);
  const settles = new Set(states.filter((state) => state.kind !== "asks").map(({ name }) => name));
  for (let grown = true; grown;) {
    grown = false;
    for (const { from, to } of transitions) {
      if (to === null || !settles.has(to) || settles.has(from)) continue;
      settles.add(from);
      grown = true;
    }
  }
  return states.filter((state) => !settles.has(state.name)).map((state) => state.name);
};

interface Options {
  /** The data the machine starts with. Without it, one is drawn from its schema. */
  readonly initial?: object;
  /**
   * More events to try in every state, named as `describe` names them. Two of each are drawn from
   * its schema already, which misses a branch that needs another value.
   */
  readonly events?: ReadonlyArray<Machine.Happened>;
}

/**
 * Two of every event, all at the same time: a time of its own for each would make every state
 * with a deadline a new one, and the search would end before the deepest branch.
 */
const samples = (machine: Machine.Untyped) =>
  Effect.forEach(
    Object.entries(machine.events),
    ([name, fields], index) =>
      Effect.map(
        Arbitrary.sampleEffect(Arbitrary.schema(Schema.Struct(fields)), { count: 2, seed: index }),
        (drawn) => drawn.map((payload): Machine.Happened => ({ ...payload, _tag: name, at: 0 })),
      ),
    { concurrency: 1 },
  ).pipe(Effect.map((all) => all.flat()));

const named = (events: ReadonlyArray<Machine.Tagged>) =>
  events.map((event) => event._tag).join(", ");

/** What is wrong with the table, and how much of it was explored. */
export const check = Effect.fn("TestPlanner.check")(function* (
  machine: Machine.Untyped,
  options: Options = {},
) {
  const drawn = yield* samples(machine);
  const report = yield* library.check(machine.compiled, {
    events: [...drawn, ...(options.events ?? [])],
    limits: { maxDepth: 64, maxStates: 50_000, maxTransitions: 1_000_000 },
    ...(options.initial === undefined ? {} : { input: options.initial }),
  });
  return {
    problems: [
      ...report.findings.map(
        ({ law, message, replay }) =>
          `${law}: ${message}${replay === undefined ? "" : ` after ${named(replay.events)}`}`,
      ),
      ...traps(machine).map((state) => `${state} never reaches a final or a waiting state`),
    ],
    states: report.stats.states,
    branches: report.stats.branches.total,
  };
}, Effect.orDie);
