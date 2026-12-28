/**
 * Checks a machine's table without running anything outside it. It plans every event in every
 * state it can reach, with the machine's own `decide`: every state is reached, every branch of
 * every cell is taken, no move builds data its state refuses or loses a fact, and no state is
 * without a way to a final or a waiting one.
 */
import * as Arbitrary from "effect/Arbitrary";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import * as Machine from "./Machine.ts";

const MAX_STATES = 50_000;

const keyOf = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const isDefect = Schema.is(Machine.Defect);

type Fields = Machine.Untyped["table"]["signals"][string];

const draw = (fields: Fields, count: number, seed: number) =>
  Arbitrary.sampleEffect(Arbitrary.schema(Schema.Struct(fields)), { count, seed });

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
   * Extra samples for branches the generated inputs miss. Use the signal name or `state.answer`.
   */
  readonly events?: ReadonlyArray<Machine.Tagged>;
}

const samples = Effect.fnUntraced(function* (machine: Machine.Untyped, options: Options) {
  const fieldsByName: Record<string, Fields> = { ...machine.table.signals };
  for (const [from, state] of Object.entries(machine.table.states)) {
    if (state.asks === undefined) continue;
    const answers = { ...state.asks, Unknown: { why: Schema.String } };
    for (const [name, fields] of Object.entries(answers)) fieldsByName[`${from}.${name}`] = fields;
  }
  const byName = new Map<string, Array<Machine.Tagged>>();
  for (const [index, [name, fields]] of Object.entries(fieldsByName).entries()) {
    const drawn = yield* draw(fields, 2, index);
    byName.set(
      name,
      drawn.map((payload) => ({ ...payload, _tag: name })),
    );
  }
  for (const event of options.events ?? []) {
    const group = byName.get(event._tag);
    if (group === undefined)
      return yield* Effect.die(new Error(`No event ${event._tag} in ${machine.id}`));
    group.push(event);
  }
  return byName;
});

/** Each branch that can be taken, with the text for one that was not. */
const branchesOf = (machine: Machine.Untyped) =>
  Machine.describe(machine).transitions.flatMap((branch) => {
    if (branch.kind === "impossible") return [];
    const how =
      branch.to === null ? `stayed on ${branch.event}` : `took ${branch.event} to ${branch.to}`;
    const which = branch.if === null ? "" : `, if ${branch.if}`;
    return [{ from: branch.from, id: branch.id, missed: `${branch.from} never ${how}${which}` }];
  });

interface Node {
  readonly state: Machine.Tagged;
  /** The events that led here. */
  readonly via: ReadonlyArray<string>;
}

/** What a state can be given: every sample of every event its row answers. */
const offers = (
  machine: Machine.Untyped,
  events: ReadonlyMap<string, ReadonlyArray<Machine.Tagged>>,
  from: string,
) =>
  Object.keys(machine.table.on[from] ?? {}).flatMap((key) => {
    const name = Object.hasOwn(machine.table.signals, key) ? key : `${from}.${key}`;
    return (events.get(name) ?? []).map((sample) => ({
      name,
      event: { ...sample, _tag: key },
    }));
  });

/** What the plan gives, the text of a defect to report, or nothing for a cell that says impossible. */
const attempt = Effect.fnUntraced(function* (
  machine: Machine.Untyped,
  state: Machine.Tagged,
  event: Machine.Tagged,
) {
  const exit = yield* Effect.exit(Effect.sync(() => machine.decide(state, event)));
  if (Exit.isSuccess(exit)) return exit.value;
  const [died] = exit.cause.reasons.filter(Cause.isDieReason);
  const defect = isDefect(died?.defect) ? died.defect : undefined;
  if (defect?.kind === "impossible") return undefined;
  return defect?.message ?? Cause.pretty(exit.cause);
});

/** Plans every offer in every state that can be reached from the first one. */
const search = Effect.fnUntraced(function* (
  machine: Machine.Untyped,
  events: ReadonlyMap<string, ReadonlyArray<Machine.Tagged>>,
  first: Machine.Tagged,
) {
  const queue: Array<Node> = [{ state: first, via: [] }];
  const seen = new Set([yield* keyOf(first)]);
  const reached = new Set([first._tag]);
  const taken = new Set<string>();
  /** Each defect once, with the first way to it. */
  const defects = new Map<string, string>();
  const facts = Object.entries(machine.table.facts ?? {});
  /** Per state, the facts that held in every value of it so far. */
  const holds = new Map<string, ReadonlyArray<string>>();
  const visit = (state: Machine.Tagged) => {
    const before = holds.get(state._tag) ?? facts.map(([name]) => name);
    const still = facts.filter(([name, fact]) => before.includes(name) && fact(state));
    holds.set(
      state._tag,
      still.map(([name]) => name),
    );
  };
  visit(first);

  for (const node of queue) {
    for (const { name, event } of offers(machine, events, node.state._tag)) {
      const via = [...node.via, name];
      const planned = yield* attempt(machine, node.state, event);
      if (planned === undefined) continue;
      if (typeof planned === "string") {
        if (!defects.has(planned)) defects.set(planned, `${planned}, after ${via.join(", ")}`);
        continue;
      }
      taken.add(planned.branch);
      if (planned._tag !== "Moved") continue;
      const key = yield* keyOf(planned.next);
      if (seen.has(key) || seen.size >= MAX_STATES) continue;
      seen.add(key);
      reached.add(planned.next._tag);
      visit(planned.next);
      queue.push({ state: planned.next, via });
    }
  }
  return { states: seen.size, reached, taken, holds, defects: [...defects.values()] };
});

/** What is wrong with the table, and how much of it was explored. */
export const check = Effect.fn("TestPlanner.check")(function* (
  machine: Machine.Untyped,
  options: Options = {},
) {
  const { table } = machine;
  const events = yield* samples(machine, options);
  const start = table.states[table.initial];
  const [drawn] = options.initial === undefined ? yield* draw(start?.data ?? {}, 1, 0) : [];
  const initial = Schema.toType(Schema.TaggedStruct(table.initial, start?.data ?? {}));
  const first = yield* Schema.decodeEffect(initial)({
    ...drawn,
    ...options.initial,
    _tag: table.initial,
  });
  const { states, reached, taken, holds, defects } = yield* search(machine, events, first);

  const branches = branchesOf(machine);
  return {
    problems: [
      ...defects,
      ...(states >= MAX_STATES ? [`more than ${MAX_STATES} states: the search did not end`] : []),
      ...Object.keys(table.states)
        .filter((name) => !reached.has(name))
        .map((name) => `${name} is never reached`),
      ...branches
        .filter(({ from, id }) => reached.has(from) && !taken.has(id))
        .map(({ missed }) => missed),
      ...traps(machine).map((state) => `${state} never reaches a final or a waiting state`),
    ],
    states,
    branches: branches.length,
    /** Per state that was reached, the facts that held in every value of it. */
    holds: Object.fromEntries(holds),
  };
}, Effect.orDie);
