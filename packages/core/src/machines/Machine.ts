/**
 * A lifecycle as a table: per state, what every event does. A state either asks one question,
 * waits for a signal, or is final. Its row must answer every signal, every answer of its question
 * including `Unknown`. A missing cell does not compile.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** The fields of a state or an event: schemas that need no service to decode. */
type Fields = Readonly<Record<string, Schema.Codec<unknown, unknown>>>;
type Events = Readonly<Record<string, Fields & { readonly at?: never }>>;
type Data<F extends Fields> = Schema.Struct.Type<F>;

/** A question always admits an inconclusive answer, `Unknown`. */
export interface Question<Name extends string = string, Answers extends Events = Events> {
  readonly name: Name;
  readonly answers: Answers;
}

export const question = <const Name extends string, const Answers extends Events>(
  name: Name,
  answers: Answers & { readonly Unknown?: never },
): Question<Name, Answers> => ({ name, answers });

export type AnswerOf<Q> =
  Q extends Question<string, infer A>
    ? { readonly [N in keyof A]: { readonly _tag: N } & Data<A[N]> }[keyof A]
    : never;

type StateSpec = {
  readonly data: Fields;
  /** What holds while the machine is in this state. */
  readonly about: string;
} & (
  | {
      readonly asks: Question;
      readonly waits?: never;
      readonly final?: never;
    }
  /** Nothing happens until a signal: the text says whose. */
  | {
      readonly waits: string;
      readonly asks?: never;
      readonly final?: never;
    }
  | { readonly final: true; readonly asks?: never; readonly waits?: never }
);

type States = Readonly<Record<string, StateSpec>>;
type Signals = Events;

type StateOf<S extends States, K extends keyof S = keyof S> = K extends keyof S & string
  ? { readonly _tag: K } & Data<S[K]["data"]>
  : never;

type SignalOf<G extends Signals> = {
  readonly [N in keyof G]: { readonly _tag: N } & Data<G[N]>;
}[keyof G];

/** When the event reached the driver, in epoch milliseconds. */
interface At {
  readonly at: number;
}

type Go<S extends States, From extends keyof S, E, To extends keyof S> = {
  readonly [T in To]: { readonly to: T } & (Record<never, never> extends Data<S[T]["data"]>
    ? { readonly data?: (state: StateOf<S, From>, event: E & At) => Data<S[T]["data"]> }
    : { readonly data: (state: StateOf<S, From>, event: E & At) => Data<S[T]["data"]> });
}[To];

type Leaf<S extends States, From extends keyof S, E, To extends keyof S> =
  /** Nothing changes, for the reason given. */
  | { readonly stay: string }
  /** A defect when it happens, with the reason it should not. */
  | { readonly impossible: string }
  | (S[From] extends { readonly final: true } ? never : Go<S, From, E, To>);

type Guarded<S extends States, From extends keyof S, E, To extends keyof S> = Leaf<
  S,
  From,
  E,
  To
> & {
  readonly if: string;
  readonly when: (state: StateOf<S, From>, event: E & At) => boolean;
};

type Unguarded = { readonly if?: never; readonly when?: never };

/** One answer, or guarded ones tried in order with a last one that always applies. */
type Cell<S extends States, From extends keyof S, E, To extends keyof S = keyof S> =
  | (Leaf<S, From, E, To> & Unguarded)
  | readonly [...ReadonlyArray<Guarded<S, From, E, To>>, Leaf<S, From, E, To> & Unguarded];

/** The states that are not final. No answer is not a verdict: `Unknown` only moves to these. */
type Open<S extends States> = {
  readonly [K in keyof S]: S[K] extends { readonly final: true } ? never : K;
}[keyof S];

type Row<S extends States, G extends Signals, From extends keyof S> = {
  readonly [N in keyof G]: Cell<S, From, Data<G[N]>>;
} & (S[From] extends { readonly asks: Question<string, infer A> }
  ? { readonly [N in keyof A]: Cell<S, From, Data<A[N]>> } & {
      readonly Unknown: Cell<S, From, { readonly why: string }, Open<S>>;
    } & {
      readonly [N in keyof A & keyof G & string as `${N} is a signal and an answer`]: never;
    }
  : unknown);

interface Spec<S extends States, G extends Signals, I extends keyof S & string> {
  readonly id: string;
  readonly states: S;
  /** What may arrive from outside at any time: a person, the API, an event of the engine. */
  readonly signals: G & { readonly Unknown?: never };
  readonly initial: I;
  /** What only ever becomes true: a move that would make one false again is a defect. */
  readonly facts?: Readonly<Record<string, (state: StateOf<S>) => boolean>>;
  readonly on: NoInfer<{ readonly [From in keyof S]: Row<S, G, From> }>;
}

export class Defect extends Schema.TaggedError<Defect>()("MachineDefect", {
  machine: Schema.String,
  state: Schema.String,
  event: Schema.String,
  /** `impossible`: the table says the event cannot come there. `table`: the table is wrong. */
  kind: Schema.Literals(["impossible", "table"]),
  reason: Schema.String,
}) {
  override get message() {
    return `${this.machine} in ${this.state} got ${this.event}: ${this.reason}`;
  }
}

/** A state or an event: its name, and the fields its schema gives it. */
export interface Tagged {
  readonly _tag: string;
  readonly [field: string]: unknown;
}

/** An event as a row names it: a signal or an answer to the state's question. */
export interface Happened extends Tagged {
  readonly at: number;
}

/** `branch`: which answer of the cell applied, as `describe` names it. */
type Planned =
  | { readonly _tag: "Moved"; readonly next: Tagged; readonly branch: string }
  | { readonly _tag: "Stayed"; readonly reason: string; readonly branch: string };

interface Branch {
  readonly if?: string;
  readonly when?: (state: Tagged, event: Tagged) => boolean;
  readonly stay?: string;
  readonly impossible?: string;
  readonly to?: string;
  readonly data?: (state: Tagged, event: Tagged) => object;
}

/** A table as the driver and the tools read it: by the names of its states and events. */
interface Table {
  readonly id: string;
  readonly initial: string;
  readonly states: States;
  readonly signals: Signals;
  readonly facts?: Readonly<Record<string, (state: Tagged) => boolean>>;
  readonly on: Readonly<Record<string, Readonly<Record<string, Branch | ReadonlyArray<Branch>>>>>;
}

type Mode = "run" | "unwind" | "wait";

/** A machine without the types of its states: what runs. */
export interface Untyped {
  readonly modes?: Readonly<Record<string, Mode>>;
  readonly id: string;
  readonly table: Table;
  /** Every event by the name `describe` gives it, with the fields it carries. */
  readonly events: Readonly<Record<string, Fields>>;
  /** Apply one event synchronously. An impossible event throws a `Defect`. */
  readonly decide: (state: Tagged, event: Happened) => Planned;
  /** What `event` does in `state`. Dies with a `Defect` on an impossible one. */
  readonly plan: (state: Tagged, event: Happened) => Effect.Effect<Planned>;
}

interface Machine<S extends States, G extends Signals, I extends keyof S & string> extends Untyped {
  /** Apply a signal in memory. State fields must support synchronous validation. */
  readonly transition: (state: StateOf<S>, signal: SignalOf<G> & At) => StateOf<S>;
  readonly "~types"?: { readonly states: S; readonly signals: G; readonly initial: I };
}

type Types<M extends Untyped> = NonNullable<M extends { readonly "~types"?: infer T } ? T : never>;
export type StatesOf<M extends Untyped> =
  Types<M> extends { readonly states: infer S extends States } ? S : never;
export type State<M extends Untyped> = StateOf<StatesOf<M>>;
export type Signal<M extends Untyped> =
  Types<M> extends { readonly signals: infer G extends Signals } ? SignalOf<G> : never;
const isList = (cell: Branch | ReadonlyArray<Branch>): cell is ReadonlyArray<Branch> =>
  Array.isArray(cell);
const branchesOf = (cell: Branch | ReadonlyArray<Branch>) => (isList(cell) ? cell : [cell]);

/** The answers of a question carry its name: two states may ask questions with a `Ready`. */
export const eventName = (state: StateSpec | undefined, key: string, signals: Signals) =>
  state?.asks !== undefined && !(key in signals) ? `${state.asks.name}.${key}` : key;

/** A time in epoch milliseconds: what every event carries. */
export const at = Schema.Int;

const eventsOf = (table: Table) => {
  const events: Record<string, Fields> = {};
  for (const [name, fields] of Object.entries(table.signals)) events[name] = { ...fields, at };
  for (const state of Object.values(table.states)) {
    if (state.asks === undefined) continue;
    const answers = { ...state.asks.answers, Unknown: { why: Schema.String } };
    for (const [name, fields] of Object.entries(answers)) {
      events[`${state.asks.name}.${name}`] = { ...fields, at };
    }
  }
  return events;
};

/** The events the row of `state` must answer. */
const keysOf = (state: StateSpec, signals: Signals) => [
  ...Object.keys(signals),
  ...(state.asks === undefined ? [] : [...Object.keys(state.asks.answers), "Unknown"]),
];

const wrongCell = (table: Table, from: string, key: string) => {
  const cell = table.on[from]?.[key];
  if (cell === undefined) return ["has no cell"];
  const branches = branchesOf(cell);
  return branches.flatMap((branch, index) => {
    const last = index === branches.length - 1;
    const target = branch.to === undefined ? undefined : table.states[branch.to];
    return [
      ...((branch.when === undefined) === last ? [] : ["needs guards on all but its last branch"]),
      ...(branch.to !== undefined && target === undefined ? [`moves to ${branch.to}`] : []),
      ...(branch.to !== undefined && table.states[from]?.final === true
        ? ["moves out of a final state"]
        : []),
      ...(key === "Unknown" && target?.final === true
        ? [`takes no answer for a verdict: it moves to the final ${branch.to}`]
        : []),
    ];
  });
};

/** What the types of `define` refuse, for a table that got past them. */
const wrong = (table: Table) => {
  const events = [
    ...Object.entries(table.signals),
    ...Object.values(table.states).flatMap((state) => Object.entries(state.asks?.answers ?? {})),
  ];
  const states = Object.entries(table.states).flatMap(([name, state]) => {
    const kinds = [state.asks, state.waits, state.final].filter((kind) => kind !== undefined);
    const keys = keysOf(state, table.signals);
    return [
      ...(kinds.length === 1 ? [] : ["asks, waits or is final: exactly one of them"]),
      ...keys
        .filter((key, index) => keys.indexOf(key) !== index)
        .map((key) => `has ${key} as a signal and as an answer`),
      ...keys.flatMap((key) => wrongCell(table, name, key).map((why) => `on ${key} ${why}`)),
    ].map((why) => `${name} ${why}`);
  });
  return [
    ...events
      .filter(([name]) => name === "Unknown")
      .map(([name]) => `${name} is a name of the driver`),
    ...events
      .filter(([, fields]) => "at" in fields)
      .map(([name]) => `${name} cannot declare at because the driver supplies it`),
    ...(table.initial in table.states ? [] : [`${table.initial} is not a state`]),
    ...states,
  ];
};

/** The name of one branch of a cell, the same for `plan` and `describe`. */
const branchName = (from: string, event: string, index: number) => `${from}/${event}/${index}`;

const build = (table: Table) => {
  const { id, states, on } = table;
  const problems = wrong(table);
  if (problems.length > 0) {
    throw new Error(`The table of ${id} is wrong. ${problems.join(". ")}.`);
  }
  const validators = new Map(
    Object.entries(states).map(([name, state]) => {
      const decode =
        Object.keys(state.data).length === 0
          ? () => Option.some({ _tag: name })
          : Schema.decodeUnknownOption(Schema.toType(Schema.TaggedStruct(name, state.data)));
      return [name, decode] as const;
    }),
  );
  const defect = (state: Tagged, event: Happened, kind: Defect["kind"], reason: string): never => {
    throw Defect.make({ machine: id, state: state._tag, event: event._tag, kind, reason });
  };
  const decide = (state: Tagged, event: Happened): Planned => {
    const cell = on[state._tag]?.[event._tag];
    if (cell === undefined)
      return defect(state, event, "table", "the state has no cell for this event");
    const branches = branchesOf(cell);
    const index = branches.findIndex((each) => each.when?.(state, event) ?? true);
    const found = branches[index];
    if (found === undefined) return defect(state, event, "table", "no branch applies");
    if (found.impossible !== undefined) return defect(state, event, "impossible", found.impossible);
    const branch = branchName(
      state._tag,
      eventName(states[state._tag], event._tag, table.signals),
      index,
    );
    if (found.to === undefined) return { _tag: "Stayed", reason: found.stay ?? "", branch };
    const decoded = validators.get(found.to)?.({ ...found.data?.(state, event), _tag: found.to });
    if (decoded === undefined || Option.isNone(decoded)) {
      return defect(
        state,
        event,
        "table",
        `the move to ${found.to} builds data that state refuses`,
      );
    }
    const next = decoded.value;
    for (const [name, holds] of Object.entries(table.facts ?? {})) {
      if (holds(state) && !holds(next)) {
        return defect(state, event, "table", `the move to ${next._tag} loses the fact ${name}`);
      }
    }
    return { _tag: "Moved", next, branch };
  };
  const transition = (state: Tagged, event: Happened) => {
    const move = decide(state, event);
    return move._tag === "Moved" ? move.next : state;
  };
  const plan = (state: Tagged, event: Happened) => Effect.sync(() => decide(state, event));
  return { id, table, events: eventsOf(table), decide, plan, transition };
};

/** Throws when the table is wrong in a way its types did not catch. */
export const define = <
  const S extends States,
  const G extends Signals,
  const I extends keyof S & string,
>(
  spec: Spec<S, G, I>,
): Machine<S, G, I> =>
  // oxlint-disable-next-line typescript/consistent-type-assertions -- the one place a table typed by its states becomes one read by name: the types above hold for whoever wrote it, and nothing below needs them.
  build(spec as unknown as Table) as unknown as Machine<S, G, I>;

/** Progress within one drive. A restart always starts fresh. */
export type Progress = "fresh" | "verified" | "stopped" | "cleaned";

/** Attach an ordered plan to a machine. Each pass reads the caller's current steps.
 * A restart or failed attempt requires verification before any step can run.
 * Only plan cleanup after workers stop and cancellation is visible in the steps. */
export const sequence = <M extends Untyped, Step extends object>(
  machine: M,
  options: {
    readonly modes: string extends keyof StatesOf<M>
      ? never
      : {
          readonly [K in keyof StatesOf<M>]: StatesOf<M>[K] extends { readonly final: true }
            ? "wait"
            : Mode;
        };
    readonly done: (step: Step) => boolean;
    readonly active: (step: Step) => boolean;
    readonly needsCleanup: (step: Step) => boolean;
  },
) => {
  const { done, active, needsCleanup } = options;
  const modes = Object.freeze({ ...options.modes });
  const states = machine.table.states;
  for (const [name, state] of Object.entries(states)) {
    const mode = modes[name];
    if (mode !== "wait" && (state.final === true || (mode !== "run" && mode !== "unwind"))) {
      throw new Error(`Invalid sequence mode for ${machine.id} in ${name}`);
    }
  }
  for (const name of Object.keys(modes)) {
    if (!Object.hasOwn(states, name)) throw new Error(`Unknown state ${name} in ${machine.id}`);
  }
  const next = (state: State<M>, steps: ReadonlyArray<Step>, progress: Progress) => {
    const mode = modes[state._tag];
    if (mode === undefined) throw new Error(`No sequence mode for ${machine.id} in ${state._tag}`);
    switch (mode) {
      case "wait":
        return { _tag: "Wait" } as const;
      case "run": {
        if (progress !== "verified") return { _tag: "Verify" } as const;
        const step = steps.find((step) => !done(step));
        return step === undefined
          ? ({ _tag: "Complete" } as const)
          : ({ _tag: "RunStep", step } as const);
      }
      case "unwind": {
        const cancel = steps.filter(active);
        if (cancel.length > 0 || (progress !== "stopped" && progress !== "cleaned")) {
          return { _tag: "StopWorkers", steps, cancel } as const;
        }
        return progress === "stopped"
          ? ({ _tag: "Cleanup", steps: steps.filter(needsCleanup) } as const)
          : ({ _tag: "Finish" } as const);
      }
    }
  };
  return { ...machine, modes, next };
};

const kindOf = (state: StateSpec) =>
  state.asks !== undefined ? "asks" : state.waits !== undefined ? "waits" : "final";

/** A machine as plain data, for a tool that draws it. */
const describeTable = ({ table, modes }: Untyped) => {
  const questions = new Map<string, Question>();
  for (const state of Object.values(table.states)) {
    if (state.asks !== undefined) questions.set(state.asks.name, state.asks);
  }
  return {
    id: table.id,
    initial: table.initial,
    signals: Object.keys(table.signals),
    facts: Object.keys(table.facts ?? {}),
    questions: [...questions.values()].map((asked) => ({
      name: asked.name,
      answers: [...Object.keys(asked.answers), "Unknown"],
    })),
    states: Object.entries(table.states).map(([name, state]) => ({
      name,
      about: state.about,
      ...(modes === undefined ? {} : { mode: modes[name] ?? null }),
      data: Object.keys(state.data),
      kind: kindOf(state),
      asks: state.asks?.name ?? null,
      waits: state.waits ?? null,
    })),
    transitions: Object.entries(table.states).flatMap(([from, state]) =>
      Object.entries(table.on[from] ?? {}).flatMap(([key, cell]) => {
        const event = eventName(state, key, table.signals);
        return branchesOf(cell).map((branch, index) => ({
          id: branchName(from, event, index),
          from,
          event,
          if: branch.if ?? null,
          kind:
            branch.to !== undefined ? "move" : branch.stay !== undefined ? "stay" : "impossible",
          to: branch.to ?? null,
          reason: branch.stay ?? branch.impossible ?? null,
        }));
      }),
    ),
  };
};

export interface Reconciliation<Name extends string = string> {
  readonly id: string;
  readonly rules: ReadonlyArray<Name>;
}

/** Decide from one snapshot. The first non-null result wins, otherwise the final rule runs. */
export const reconcile = <
  Input,
  Output extends NonNullable<unknown>,
  const Name extends string,
>(spec: {
  readonly id: string;
  readonly rules: ReadonlyArray<readonly [Name, (input: NoInfer<Input>) => NoInfer<Output> | null]>;
  readonly otherwise: readonly [Name, (input: Input) => Output];
}) => {
  const {
    id,
    otherwise: [fallback, last],
  } = spec;
  const checks = spec.rules.map(([rule, apply]) => ({ rule, apply }));
  const rules = Object.freeze([...checks.map(({ rule }) => rule), fallback]);
  if (new Set(rules).size !== rules.length) throw new Error(`Duplicate rule in ${id}`);
  const decide = (input: Input) => {
    for (const { rule, apply } of checks) {
      const value = apply(input);
      if (value !== null) return { rule, value };
    }
    return { rule: fallback, value: last(input) };
  };
  return { id, rules, decide };
};

const describeRules = <Name extends string>(machine: Reconciliation<Name>) => ({
  id: machine.id,
  rules: machine.rules.map((name, i) => ({
    name,
    priority: i + 1,
    fallback: i === machine.rules.length - 1,
  })),
});

/** Describe a transition table or the priority and fallback of an observation-driven machine. */
export function describe(machine: Untyped): ReturnType<typeof describeTable>;
export function describe<Name extends string>(
  machine: Reconciliation<Name>,
): ReturnType<typeof describeRules<Name>>;
export function describe(
  machine: Untyped | Reconciliation,
): ReturnType<typeof describeTable> | ReturnType<typeof describeRules>;
export function describe(machine: Untyped | Reconciliation) {
  return "table" in machine ? describeTable(machine) : describeRules(machine);
}
